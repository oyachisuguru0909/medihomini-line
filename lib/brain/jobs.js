// 頭脳の仕事（原稿づくり）。最大品質だと5分を超えることがあるため、Message Batches API に出して、できたら受け取る。
// 受け取りは lib/brain/queue.js（カルテのページの確認・LINEの受信・定期実行のたびに確かめる）。
// 終わったら依頼した人にLINEで知らせる。バッチは24時間で期限切れになるので、それより長く動いたままのものは「時間切れ」。
import { buildManuscriptInput } from '../karte.js';
import { manuscriptParams, finishManuscript, FIELDS } from './manuscript.js';
import { createBatch, messageResult } from './claude.js';
import { taskConfig, creativeFallbackEffort } from './models.js';

export const STALE_AFTER_MS = 25 * 60 * 60 * 1000;

export async function createBrainJob(db, { kind, jobPostingId, requestedBy }) {
  const [row] = await db.query(
    'INSERT INTO brain_jobs (kind, job_posting_id, requested_by) VALUES ($1, $2, $3) RETURNING id, status',
    [kind, jobPostingId ?? null, requestedBy ?? null],
  );
  return row;
}

async function failBrainJob(db, id, error) {
  await db.query(
    "UPDATE brain_jobs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status IN ('queued', 'running')",
    [id, String(error).slice(0, 1000)],
  );
}

export async function getManuscript(db, id) {
  const [row] = await db.query(
    'SELECT id, job_posting_id, fields, issues, needs_confirmation, model, usage, created_at FROM manuscripts WHERE id = $1',
    [id],
  );
  return row ?? null;
}

/** 仕事の状態（できていれば原稿も）。動いたまま25時間たったものは stale: true */
export async function getBrainJob(db, id, { now = Date.now() } = {}) {
  const [job] = await db.query(
    'SELECT id, kind, job_posting_id, status, manuscript_id, error, created_at, started_at, finished_at FROM brain_jobs WHERE id = $1',
    [id],
  );
  if (!job) return null;
  const stale = job.status === 'running' && job.started_at && now - new Date(job.started_at).getTime() > STALE_AFTER_MS;
  const manuscript = job.manuscript_id ? await getManuscript(db, job.manuscript_id) : null;
  return { ...job, stale, manuscript };
}

const label = (key) => FIELDS.find((f) => f.key === key)?.label ?? key;
const text = (t) => ({ type: 'text', text: t });

/** 原稿づくりをバッチに出す（すぐ終わる）。出せなければ失敗にして、理由を投げる */
export async function submitManuscriptJob(db, jobId, { env = {}, fetchImpl = fetch, sleep } = {}) {
  const [job] = await db.query("SELECT id, job_posting_id FROM brain_jobs WHERE id = $1 AND status = 'queued'", [jobId]);
  if (!job) return null;
  try {
    const batch = await createManuscriptBatch(db, job, { env, fetchImpl, sleep });
    await db.query(
      "UPDATE brain_jobs SET status = 'running', started_at = now(), batch_id = $2 WHERE id = $1 AND status = 'queued'",
      [job.id, batch.id],
    );
    return batch.id;
  } catch (err) {
    await failBrainJob(db, job.id, err.message ?? err);
    throw err;
  }
}

async function createManuscriptBatch(db, job, { env, fetchImpl, sleep, effort }) {
  const input = await buildManuscriptInput(db, job.job_posting_id);
  if (!input) throw new Error('求人が見つかりません');
  return createBatch({
    apiKey: env.ANTHROPIC_API_KEY,
    requests: [{ customId: `job-${job.id}`, params: manuscriptParams(input, { env, effort }) }],
    fetchImpl,
    sleep,
  });
}

/** 最大品質で上限に届いて切れたら、1段下げて1回だけつくり直す（出し直せたら true） */
async function retryManuscriptLower(db, job, err, { env, fetchImpl, sleep, log }) {
  const fallback = creativeFallbackEffort(env);
  if (err?.type !== 'truncated' || !fallback || job.effort) return false;
  try {
    const batch = await createManuscriptBatch(db, job, { env, fetchImpl, sleep, effort: fallback });
    const rows = await db.query(
      "UPDATE brain_jobs SET batch_id = $2, effort = $3, checked_at = NULL WHERE id = $1 AND status = 'running' RETURNING id",
      [job.id, batch.id, fallback],
    );
    return rows.length > 0;
  } catch (e) {
    log(e);
    return false;
  }
}

/** バッチの結果（1件）を受け取って、原稿を残し、依頼した人に知らせる。push(userId, messages) */
export async function finishManuscriptJob(db, job, result, { env = {}, push = null, log = console.error, karteUrl = null, fetchImpl = fetch, sleep } = {}) {
  const notify = async (t) => {
    if (push && job.requested_by) await push(job.requested_by, [text(t)]).catch(log);
  };
  try {
    const r = result?.result;
    if (r?.type !== 'succeeded') throw new Error(resultError(r));
    let res;
    try {
      res = messageResult(r.message);
    } catch (err) {
      if (await retryManuscriptLower(db, job, err, { env, fetchImpl, sleep, log })) return 'resubmitted';
      throw err;
    }
    const input = await buildManuscriptInput(db, job.job_posting_id);
    if (!input) throw new Error('求人が見つかりません');
    const done = finishManuscript(res.text, input);
    const [m] = await db.query(
      `INSERT INTO manuscripts (job_posting_id, fields, issues, needs_confirmation, model, usage)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6::jsonb) RETURNING id`,
      [job.job_posting_id, JSON.stringify(done.fields), JSON.stringify(done.issues), JSON.stringify(done.needsConfirmation), res.model ?? taskConfig('creative', env).model, JSON.stringify(res.usage ?? {})],
    );
    const updated = await db.query(
      "UPDATE brain_jobs SET status = 'done', manuscript_id = $2, finished_at = now() WHERE id = $1 AND status = 'running' RETURNING id",
      [job.id, m.id],
    );
    if (!updated.length) return 'skipped';
    const lines = [`原稿ができました（${input.facilityName}・${input.jobType}）。`];
    if (job.effort) lines.push(`（最大品質では長くなりすぎて途中で切れたため、1段下げた設定（${job.effort}）でつくり直しました）`);
    if (done.issues.length) lines.push(`直すところ：${done.issues.map((i) => i.message).join('／')}`);
    if (done.needsConfirmation.length) lines.push(`確かめる項目：${done.needsConfirmation.map(label).join('、')}`);
    if (karteUrl) lines.push(`カルテのページで確認してください。\n${karteUrl}`);
    await notify(lines.join('\n'));
    return 'done';
  } catch (err) {
    log(err);
    await failBrainJob(db, job.id, err.message ?? err);
    await notify(`原稿をつくれませんでした（${err.message ?? err}）。カルテのページからやり直してください。`);
    return 'failed';
  }
}

/** バッチの結果が「成功」でなかったときの理由 */
export function resultError(r) {
  if (!r) return '結果が見つかりませんでした';
  if (r.type === 'expired') return '混み合っていたため、時間内にできませんでした';
  if (r.type === 'canceled') return '取り消されました';
  if (r.type === 'errored') return `頭脳でエラーが起きました（${r.error?.error?.type ?? r.error?.type ?? 'error'}）`;
  return `うまくいきませんでした（${r.type}）`;
}
