// 定期実行の入口。GET /api/cron/brain
// CRON_SECRET を設定すると、Vercelの定期実行（Authorization: Bearer CRON_SECRET）だけを通す。
// 設定がなくても、やることは「終わった仕事を受け取る」だけで、同じ仕事は30秒に1回しか確かめない。
import { getDb } from './db.js';
import { pushMessage } from './line.js';
import { checkBrainBatches } from './brain/queue.js';
import { karteUrl } from './karte.js';

export async function handleBrainCron(request, env, deps = {}) {
  const log = deps.log ?? console.error;
  const fetchImpl = deps.fetch ?? fetch;
  if (env.CRON_SECRET && request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
    return new Response('unauthorized', { status: 401 });
  }
  const db = deps.db !== undefined ? deps.db : getDb(env);
  if (!db) return new Response('database not configured', { status: 500 });
  const token = env.LINE_CHANNEL_ACCESS_TOKEN;
  const push = token ? (to, messages) => pushMessage(to, messages, token, fetchImpl) : null;
  const result = await checkBrainBatches(db, { env, fetchImpl, sleep: deps.sleep, push, log, karteUrl: karteUrl(env) });
  return new Response(JSON.stringify({ ok: true, ...result }), { status: 200, headers: { 'content-type': 'application/json' } });
}
