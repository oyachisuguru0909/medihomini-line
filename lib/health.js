// 毎朝の点検（定期実行から1日1回、日本時間の9時以降）。問題か、運営の手が要ることがあるときだけ、運営のLINEに知らせる。
// - 問題：データベースの版・LINE（アクセストークン・Webhook・今月の送信数）・Claude（キー・使うモデル）・Stripe（Webhook）・
//   必要な環境変数・6時間以上終わらない頭脳の仕事・リリース後の取り違え（テスト環境のキー・案のままの規約）
// - やること：反映待ちの改善案・新着表示のお願い（実行システムができるまでは運営が手で行う）、昨日担当へ回した相談、昨日つくれなかった案
// 「止まったときの対応」の土台（設計書）。何度呼ばれても、1日に1回しか動かない
import { MIGRATIONS } from './migrate.js';
import { ANTHROPIC_VERSION } from './brain/claude.js';
import { taskConfig } from './brain/models.js';
import { TERMS_VERSION, isDraftTerms } from './legal.js';
import { jstToday } from './weeks.js';

const LINE_API = 'https://api.line.me/v2/bot';
const REQUIRED_ENV = [
  ['ANTHROPIC_API_KEY', '頭脳（Claude）'],
  ['STRIPE_SECRET_KEY', '支払い（Stripe）'],
  ['STRIPE_WEBHOOK_SECRET', '支払いの知らせ（Stripe）'],
  ['ADMIN_LINE_USER_IDS', '運営のLINE'],
  ['LIFF_ID', '担当者の登録ページ'],
  ['LIFF_SIGNUP_ID', '申し込みページ'],
  ['LIFF_ADMIN_ID', 'カルテ'],
  ['LIFF_MYPAGE_ID', '会員ページ'],
  ['SCHEDULING_URL', '打ち合わせの予約ページ'],
];
const STUCK_HOURS = 6;
const QUOTA_WARN = 0.8;

const adminIds = (env) => (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);
const count = async (db, sql, params = []) => Number((await db.query(sql, params))[0]?.n ?? 0);

async function getJson(fetchImpl, url, headers) {
  const res = await fetchImpl(url, { method: 'GET', headers });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

/** LINE：アクセストークン・Webhook・今月の送信数 */
async function checkLine(env, fetchImpl, problems) {
  const token = env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) return problems.push('LINEのアクセストークン（LINE_CHANNEL_ACCESS_TOKEN）が入っていません');
  const h = { Authorization: `Bearer ${token}` };
  const info = await getJson(fetchImpl, `${LINE_API}/info`, h);
  if (!info.ok) return problems.push(`LINEのアクセストークンが使えません（${info.status}）。LINE Developersで発行し直して、Vercelに貼り直してください`);
  const hook = await getJson(fetchImpl, `${LINE_API}/channel/webhook/endpoint`, h);
  if (hook.ok && !hook.body?.active) problems.push('LINEの「Webhookの利用」がオフになっています（会員のボタンに返事ができません）');
  if (hook.ok && hook.body?.endpoint && !/\/api\/webhook$/.test(hook.body.endpoint)) problems.push(`LINEのWebhook URLが違います（${hook.body.endpoint}）`);
  const quota = await getJson(fetchImpl, `${LINE_API}/message/quota`, h);
  const used = await getJson(fetchImpl, `${LINE_API}/message/quota/consumption`, h);
  if (quota.ok && used.ok && quota.body?.type === 'limited' && quota.body.value > 0) {
    const n = Number(used.body?.totalUsage ?? 0);
    if (n >= quota.body.value * QUOTA_WARN) {
      problems.push(`今月のLINEの送信が上限の${Math.round((n / quota.body.value) * 100)}%です（${n.toLocaleString()}／${quota.body.value.toLocaleString()}通）。上限を超えるとお知らせが届かなくなるため、プランの見直しを検討してください`);
    }
  }
}

/** Claude：キーと、使っているモデルがまだ使えるか（モデルの提供が終わっていたら切り替えが要る） */
async function checkClaude(env, fetchImpl, problems) {
  if (!env.ANTHROPIC_API_KEY) return;
  const h = { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': ANTHROPIC_VERSION };
  const models = [...new Set(['creative', 'chat'].map((task) => taskConfig(task, env).model))];
  for (const model of models) {
    const r = await getJson(fetchImpl, `https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`, h);
    if (r.status === 401 || r.status === 403) return problems.push(`Claude APIのキーが使えません（${r.status}）。Claude Consoleでキーを確かめてください`);
    if (r.status === 404) problems.push(`Claudeのモデル「${model}」が使えなくなっています。新しいモデルへの切り替えが必要です`);
    else if (!r.ok) problems.push(`Claude APIに確認できませんでした（${model}・${r.status}）`);
  }
}

/** Stripe：Webhookの送信先が有効か。リリース後にテスト環境のキーのままなら知らせる */
async function checkStripe(env, fetchImpl, problems) {
  const key = env.STRIPE_SECRET_KEY;
  if (!key) return;
  if (env.RELEASED === 'true' && key.startsWith('sk_test_')) problems.push('リリース後なのに、Stripeのキーがテスト環境のものです（本当の支払いを受け取れません）');
  const r = await getJson(fetchImpl, 'https://api.stripe.com/v1/webhook_endpoints?limit=100', { Authorization: `Bearer ${key}` });
  if (!r.ok) return problems.push(`Stripeに確認できませんでした（${r.status}）。キーを確かめてください`);
  const hooks = (r.body?.data ?? []).filter((w) => /\/api\/stripe\/webhook/.test(w.url ?? ''));
  if (!hooks.length) problems.push('StripeにこのサービスのWebhookの送信先がありません（支払いが終わっても会員登録されません）');
  else if (!hooks.some((w) => w.status === 'enabled')) problems.push('StripeのWebhookの送信先が止まっています（支払いが終わっても会員登録されません）');
}

/**
 * 毎朝の点検。1日1回だけ動く（日本時間の9時より前は動かない）。
 * @returns {Promise<{ skipped?: boolean, problems?: number, todos?: number, sent?: boolean }>}
 */
export async function runDailyCheck(db, { now = new Date(), env = {}, fetchImpl = fetch, push = null, log = console.error, force = false } = {}) {
  const today = jstToday(now);
  const hour = new Date(now.getTime() + 9 * 3600_000).getUTCHours();
  if (!force && hour < 9) return { skipped: true };
  if (!force) {
    const [claimed] = await db.query("INSERT INTO settings (key, value) VALUES ($1, 'x') ON CONFLICT (key) DO NOTHING RETURNING key", [`daily_check:${today}`]);
    if (!claimed) return { skipped: true };
  }
  const problems = [];
  const todos = [];
  const guard = (p, label) => p.catch((err) => (log(err), problems.push(`${label}を確かめられませんでした（${String(err?.message ?? err).slice(0, 80)}）`)));

  // データベースの版
  const latest = MIGRATIONS[MIGRATIONS.length - 1].version;
  const ver = await count(db, 'SELECT max(version) AS n FROM schema_migrations');
  if (ver < latest) problems.push(`データベースの版が古いままです（${ver}／最新${latest}）。デプロイのログを確かめてください`);

  // 環境変数
  const missing = REQUIRED_ENV.filter(([k]) => !env[k]).map(([k, what]) => `${k}（${what}）`);
  if (missing.length) problems.push(`Vercelの環境変数が入っていません：${missing.join('、')}`);

  await guard(checkLine(env, fetchImpl, problems), 'LINE');
  await guard(checkClaude(env, fetchImpl, problems), 'Claude API');
  await guard(checkStripe(env, fetchImpl, problems), 'Stripe');

  // リリース後の取り違え
  if (env.RELEASED === 'true' && isDraftTerms(TERMS_VERSION)) problems.push(`リリース後なのに、規約が案のままです（${TERMS_VERSION}）`);

  // 終わらない頭脳の仕事（バッチは多くが1時間以内に終わる）
  const stuck =
    (await count(db, `SELECT count(*)::int AS n FROM brain_jobs WHERE status IN ('queued', 'running') AND created_at < now() - make_interval(hours => ${STUCK_HOURS})`)) +
    (await count(db, `SELECT count(*)::int AS n FROM revision_requests WHERE status = 'proposing' AND created_at < now() - make_interval(hours => ${STUCK_HOURS})`)) +
    (await count(db, `SELECT count(*)::int AS n FROM member_requests WHERE status = 'working' AND created_at < now() - make_interval(hours => ${STUCK_HOURS})`)) +
    (await count(db, `SELECT count(*)::int AS n FROM scout_strategies WHERE status = 'proposing' AND created_at < now() - make_interval(hours => ${STUCK_HOURS})`));
  if (stuck) problems.push(`頭脳の仕事が${STUCK_HOURS}時間以上終わっていません（${stuck}件）。Claude Consoleのバッチの状態を確かめてください`);

  // 運営の手が要ること（実行システムができるまで）
  const [queued] = await db.query(
    `SELECT count(*)::int AS n, floor(extract(epoch FROM now() - min(chosen_at)) / 86400)::int AS days
       FROM revision_requests WHERE status = 'queued' AND chosen_at < now() - interval '1 day'`,
  );
  if (queued?.n) {
    todos.push(`反映待ちの改善案が${queued.n}件あります（いちばん古いのは${Math.max(1, queued.days)}日前）。管理画面に貼って［反映しました］を押してください（カルテのページの「運営のやること」からも押せます）`);
  }
  const refresh = await count(
    db,
    "SELECT count(*)::int AS n FROM monthly_runs WHERE refresh_answer = 'ok' AND refresh_done_by IS NULL AND refresh_answered_at < now() - interval '1 day'",
  );
  if (refresh) todos.push(`新着表示のお願いが${refresh}件、まだ終わっていません。管理画面で直して［新着にしました］を押してください（カルテのページからも押せます）`);
  const escalated = await count(db, "SELECT count(*)::int AS n FROM consult_messages WHERE escalated AND created_at > now() - interval '1 day'");
  if (escalated) todos.push(`昨日から、相談を担当へ回したものが${escalated}件あります。LINE公式アカウントの管理画面のチャットで返したか確かめてください`);
  const failed =
    (await count(db, "SELECT count(*)::int AS n FROM member_requests WHERE status = 'failed' AND created_at > now() - interval '1 day'")) +
    (await count(db, "SELECT count(*)::int AS n FROM revision_requests WHERE status = 'failed' AND created_at > now() - interval '1 day'")) +
    (await count(db, "SELECT count(*)::int AS n FROM brain_jobs WHERE status = 'failed' AND created_at > now() - interval '1 day'"));
  if (failed) todos.push(`昨日から、頭脳がつくれなかった仕事が${failed}件あります（理由はそれぞれのお知らせに書いてあります）`);
  const strategyFailed = await count(db, "SELECT count(*)::int AS n FROM scout_strategies WHERE status = 'failed' AND created_at > now() - interval '1 day'");
  if (strategyFailed) todos.push(`昨日から、スカウトの作戦をつくれなかった求人が${strategyFailed}件あります（会員には送っていません。カルテのスカウトの欄と原稿を確かめてください）`);

  if (!problems.length && !todos.length) return { problems: 0, todos: 0, sent: false };
  const body = [
    `【毎朝の点検】${Number(today.slice(5, 7))}/${Number(today.slice(8, 10))}`,
    problems.length ? `■ 問題（${problems.length}件。すぐ確かめてください）\n${problems.map((p) => `・${p}`).join('\n')}` : null,
    todos.length ? `■ やること（${todos.length}件）\n${todos.map((p) => `・${p}`).join('\n')}` : null,
  ]
    .filter(Boolean)
    .join('\n\n');
  let sent = false;
  if (push) {
    for (const id of adminIds(env)) {
      await push(id, [{ type: 'text', text: body.slice(0, 4900) }]).then(() => (sent = true)).catch(log);
    }
  }
  return { problems: problems.length, todos: todos.length, sent };
}
