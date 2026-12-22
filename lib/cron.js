// 定期実行の入口。GET /api/cron/brain
// CRON_SECRET を設定すると、Vercelの定期実行（Authorization: Bearer CRON_SECRET）だけを通す。
// やること（どれも、何度呼ばれても二重には動かない）：
//  1. バッチに出した頭脳の仕事（原稿・改善案・月報の総括）を受け取る
//  2. 週次レポート（月曜から。数字がそろった契約に送る）
//  3. 毎月の配信づくり（月はじめ。月報の総括・見直し案を頭脳に出す）
//  4. 準備ができた毎月の配信を送る／見せてから3日たったスカウトの作戦を使うことにする
//  5. 満了の30日前の更新のお知らせ／AIの使用額が上限に近づいた契約を運営に知らせる
//  6. 毎朝の点検（1日1回。問題か、運営の手が要ることがあるときだけ知らせる）
import { getDb } from './db.js';
import { pushMessage } from './line.js';
import { checkBrainBatches } from './brain/queue.js';
import { karteUrl } from './karte.js';
import { runWeeklyReports } from './weekly.js';
import { runMonthly, checkMonthlyBundles } from './monthly.js';
import { sendRenewalNotices } from './contract.js';
import { checkUsageAlerts } from './usage.js';
import { runDailyCheck } from './health.js';
import { adoptDueStrategies } from './strategy.js';

export async function handleBrainCron(request, env, deps = {}) {
  const log = deps.log ?? console.error;
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? new Date();
  if (env.CRON_SECRET && request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
    return new Response('unauthorized', { status: 401 });
  }
  const db = deps.db !== undefined ? deps.db : getDb(env);
  if (!db) return new Response('database not configured', { status: 500 });
  const token = env.LINE_CHANNEL_ACCESS_TOKEN;
  const push = token ? (to, messages) => pushMessage(to, messages, token, fetchImpl) : null;
  const opts = { env, fetchImpl, sleep: deps.sleep, push, log };
  const step = (p) => p.catch((err) => (log(err), null));
  const brain = await step(checkBrainBatches(db, { ...opts, karteUrl: karteUrl(env) }));
  const weekly = await step(runWeeklyReports(db, { ...opts, now }));
  const monthly = await step(runMonthly(db, { ...opts, now }));
  const bundles = await step(checkMonthlyBundles(db, opts));
  const adopted = await step(adoptDueStrategies(db));
  const renewals = await step(sendRenewalNotices(db, { now, push, log }));
  const usage = await step(checkUsageAlerts(db, { now, env, push, log }));
  const health = await step(runDailyCheck(db, { now, env, fetchImpl, push, log }));
  return new Response(JSON.stringify({ ok: true, ...(brain ?? {}), weekly, monthly, bundles, strategies: { adopted }, renewals, usage, health }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
