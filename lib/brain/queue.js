// バッチに出した頭脳の仕事（原稿づくり・改善案づくり・会員の依頼・月報の総括と課題と目標）が終わったかを確かめ、終わっていれば受け取る。
// 呼ぶところ：カルテのページの確認（その仕事だけ）・LINEの受信のたび・定期実行（/api/cron/brain）。
// 同じ仕事を何か所から同時に確かめても、checked_at で順番を取り、二重には受け取らない。
import { getBatch, getBatchResults } from './claude.js';
import { finishManuscriptJob } from './jobs.js';
import { finishRevision } from '../revisions.js';
import { finishMemberRequest } from '../requests.js';
import { finishMonthlyInsights } from '../monthly.js';
import { finishStrategy } from '../strategy.js';

/**
 * @param {object} db
 * @param {{ env: object, fetchImpl?: Function, sleep?: Function, push?: Function, log?: Function, karteUrl?: string | null,
 *   jobId?: number | null, revisionId?: number | null, leaseSec?: number }} opts
 *   jobId / revisionId を渡すと、その仕事だけを確かめる。leaseSec 秒以内に確かめたものは飛ばす
 * @returns {Promise<{ checked: number, finished: number }>}
 */
export async function checkBrainBatches(db, { env = {}, fetchImpl = fetch, sleep, push = null, log = console.error, karteUrl = null, jobId = null, revisionId = null, leaseSec = 30 } = {}) {
  if (!env.ANTHROPIC_API_KEY) return { checked: 0, finished: 0 };
  // 古い方式（関数の中で待つ）で止まったままのものは、時間切れにする
  await db.query(
    `UPDATE brain_jobs SET status = 'failed', error = '時間切れ', finished_at = now()
      WHERE status = 'running' AND batch_id IS NULL AND started_at < now() - interval '10 minutes'`,
  );
  const onlyRevision = revisionId !== null && jobId === null;
  const onlyJob = jobId !== null && revisionId === null;
  const jobs = onlyRevision
    ? []
    : await db.query(
        `UPDATE brain_jobs SET checked_at = now()
          WHERE status = 'running' AND batch_id IS NOT NULL
            AND (checked_at IS NULL OR checked_at < now() - make_interval(secs => $1))
            AND ($2::int IS NULL OR id = $2)
          RETURNING id, batch_id, job_posting_id, requested_by, effort`,
        [leaseSec, jobId],
      );
  const revisions = onlyJob
    ? []
    : await db.query(
        `UPDATE revision_requests SET checked_at = now()
          WHERE status = 'proposing' AND batch_id IS NOT NULL
            AND (checked_at IS NULL OR checked_at < now() - make_interval(secs => $1))
            AND ($2::int IS NULL OR id = $2)
          RETURNING *`,
        [leaseSec, revisionId],
      );
  const requests =
    onlyRevision || onlyJob
      ? []
      : await db.query(
          `UPDATE member_requests SET checked_at = now()
            WHERE status = 'working' AND batch_id IS NOT NULL
              AND (checked_at IS NULL OR checked_at < now() - make_interval(secs => $1))
            RETURNING *`,
          [leaseSec],
        );
  const months =
    onlyRevision || onlyJob
      ? []
      : await db.query(
          `UPDATE monthly_runs SET checked_at = now()
            WHERE status = 'preparing' AND batch_id IS NOT NULL AND insights IS NULL AND insights_error IS NULL
              AND (checked_at IS NULL OR checked_at < now() - make_interval(secs => $1))
            RETURNING *`,
          [leaseSec],
        );
  const strategies =
    onlyRevision || onlyJob
      ? []
      : await db.query(
          `UPDATE scout_strategies SET checked_at = now()
            WHERE status = 'proposing' AND batch_id IS NOT NULL
              AND (checked_at IS NULL OR checked_at < now() - make_interval(secs => $1))
            RETURNING *`,
          [leaseSec],
        );
  const items = [
    ...jobs.map((j) => ({ kind: 'job', row: j })),
    ...strategies.map((s) => ({ kind: 'stg', row: s })),
    ...revisions.map((r) => ({ kind: 'rev', row: r })),
    ...requests.map((r) => ({ kind: 'req', row: r })),
    ...months.map((m) => ({ kind: 'mon', row: m })),
  ];
  const admins = (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);
  let finished = 0;
  const apiKey = env.ANTHROPIC_API_KEY;
  for (const item of items) {
    try {
      const batch = await getBatch({ apiKey, id: item.row.batch_id, fetchImpl, sleep });
      if (batch.processing_status !== 'ended') continue;
      const results = await getBatchResults({ apiKey, id: item.row.batch_id, fetchImpl, sleep });
      const customId = `${item.kind}-${item.row.id}`;
      const result = results.find((r) => r.custom_id === customId) ?? null;
      if (item.kind === 'job') {
        await finishManuscriptJob(db, item.row, result, { env, push, log, karteUrl, fetchImpl, sleep });
      } else if (item.kind === 'mon') {
        await finishMonthlyInsights(db, item.row, result, { env, log, fetchImpl, sleep });
      } else if (item.kind === 'stg') {
        await finishStrategy(db, item.row, result, { env, log, fetchImpl, sleep });
      } else if (item.kind === 'req') {
        if ((await finishMemberRequest(db, item.row, result, { push, log, env, fetchImpl, sleep })) === 'failed' && push) {
          const [r] = await db.query(
            'SELECT r.id, r.error, o.name FROM member_requests r JOIN organizations o ON o.id = r.organization_id WHERE r.id = $1',
            [item.row.id],
          );
          const notice = [{ type: 'text', text: `【お知らせ】会員のご依頼の案をつくれませんでした（ご依頼#${r.id}・${r.name}）\n理由：${r.error ?? '不明'}\n会員には「つくれませんでした（回数に数えません）」と伝えています。` }];
          await Promise.all(admins.map((id) => push(id, notice).catch(log)));
        }
      } else if ((await finishRevision(db, item.row, result, { push, log, env, fetchImpl, sleep })) === 'failed' && push) {
        // 改善案がつくれなかったときは、運営にも理由を知らせる
        const [r] = await db.query(
          'SELECT r.id, r.error, r.origin, o.name FROM revision_requests r JOIN organizations o ON o.id = r.organization_id WHERE r.id = $1',
          [item.row.id],
        );
        const told = r.origin === 'member' ? '会員には「つくれませんでした」と伝えています。' : '仕組みからの改善案のため、会員には知らせていません。';
        const notice = [{ type: 'text', text: `【お知らせ】改善案をつくれませんでした（依頼#${r.id}・${r.name}）\n理由：${r.error ?? '不明'}\n${told}` }];
        await Promise.all(admins.map((id) => push(id, notice).catch(log)));
      }
      finished += 1;
    } catch (err) {
      log(err); // 次に確かめるときにやり直す
    }
  }
  return { checked: items.length, finished };
}
