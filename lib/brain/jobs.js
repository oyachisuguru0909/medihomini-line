// 頭脳の仕事（数分かかるもの）。依頼を記録して、返事をしたあとに後ろで動かす。
// 終わったら依頼した人にLINEで知らせる。動いたまま10分たったものは「時間切れ」として扱う（やり直せる）。
import { buildManuscriptInput } from '../karte.js';
import { generateManuscript, FIELDS } from './manuscript.js';
import { taskConfig } from './models.js';

export const STALE_AFTER_MS = 10 * 60 * 1000;

export async function createBrainJob(db, { kind, jobPostingId, requestedBy }) {
  const [row] = await db.query(
    'INSERT INTO brain_jobs (kind, job_posting_id, requested_by) VALUES ($1, $2, $3) RETURNING id, status',
    [kind, jobPostingId ?? null, requestedBy ?? null],
  );
  return row;
}

/** 待っている仕事を「動いている」にする（2回目は動かさない） */
async function startBrainJob(db, id) {
  const [row] = await db.query(
    `UPDATE brain_jobs SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued'
     RETURNING id, kind, job_posting_id, requested_by`,
    [id],
  );
  return row ?? null;
}

async function finishBrainJob(db, id, { manuscriptId = null, error = null }) {
  await db.query(
    `UPDATE brain_jobs SET status = $2, manuscript_id = $3, error = $4, finished_at = now() WHERE id = $1`,
    [id, error ? 'failed' : 'done', manuscriptId, error ? String(error).slice(0, 1000) : null],
  );
}

export async function getManuscript(db, id) {
  const [row] = await db.query(
    'SELECT id, job_posting_id, fields, issues, needs_confirmation, model, created_at FROM manuscripts WHERE id = $1',
    [id],
  );
  return row ?? null;
}

/** 仕事の状態（できていれば原稿も）。動いたまま10分たったものは stale: true */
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

/** 原稿をつくる仕事を動かす。push(userId, text) で依頼した人に知らせる */
export async function runManuscriptJob(db, jobId, { env = {}, fetchImpl = fetch, sleep, log = console.error, push = null, karteUrl = null } = {}) {
  const job = await startBrainJob(db, jobId);
  if (!job) return 'skipped';
  const notify = async (text) => {
    if (push && job.requested_by) await push(job.requested_by, text).catch(log);
  };
  try {
    const input = await buildManuscriptInput(db, job.job_posting_id);
    if (!input) throw new Error('求人が見つかりません');
    const res = await generateManuscript(input, { env, fetchImpl, sleep });
    const [m] = await db.query(
      `INSERT INTO manuscripts (job_posting_id, fields, issues, needs_confirmation, model, usage)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6::jsonb) RETURNING id`,
      [job.job_posting_id, JSON.stringify(res.fields), JSON.stringify(res.issues), JSON.stringify(res.needsConfirmation), taskConfig('creative', env).model, JSON.stringify(res.usage ?? {})],
    );
    await finishBrainJob(db, jobId, { manuscriptId: m.id });
    const lines = [`原稿ができました（${input.facilityName}・${input.jobType}）。`];
    if (res.issues.length) lines.push(`直すところ：${res.issues.map((i) => i.message).join('／')}`);
    if (res.needsConfirmation.length) lines.push(`確かめる項目：${res.needsConfirmation.map(label).join('、')}`);
    if (karteUrl) lines.push(`カルテのページで確認してください。\n${karteUrl}`);
    await notify(lines.join('\n'));
    return 'done';
  } catch (err) {
    log(err);
    await finishBrainJob(db, jobId, { error: err.message ?? String(err) });
    await notify(`原稿をつくれませんでした（${err.message ?? err}）。カルテのページからやり直してください。`);
    return 'failed';
  }
}
