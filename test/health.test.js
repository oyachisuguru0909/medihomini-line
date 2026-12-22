// 毎朝の点検（lib/health.js）を確かめる。LINE・Claude・StripeのAPIはにせもの。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { runDailyCheck } from '../lib/health.js';
import { createOrganization } from '../lib/store.js';
import { saveFacility, saveJobPosting } from '../lib/karte.js';
import { createTestDb } from './helpers.js';

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

const env = {
  LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
  ANTHROPIC_API_KEY: 'sk-ant-test',
  STRIPE_SECRET_KEY: 'sk_test_x',
  STRIPE_WEBHOOK_SECRET: 'whsec_x',
  ADMIN_LINE_USER_IDS: 'Uadmin',
  LIFF_ID: 'a',
  LIFF_SIGNUP_ID: 'b',
  LIFF_ADMIN_ID: 'c',
  LIFF_MYPAGE_ID: 'd',
  SCHEDULING_URL: 'https://example.com/s',
};
const NOON = new Date('2026-12-22T03:00:00Z'); // 日本時間12時
const EARLY = new Date('2026-12-22T20:00:00Z'); // 日本時間 翌5時

/** LINE・Claude・Stripeの読み取りAPIのにせもの。o で答えを変える */
function apis(o = {}) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ host: u.host, path: u.pathname, method: init.method ?? 'GET' });
    if (u.host === 'api.line.me') {
      if (u.pathname === '/v2/bot/info') return o.lineToken === false ? json({ message: 'invalid' }, 401) : json({ basicId: '@643fmhpx' });
      if (u.pathname === '/v2/bot/channel/webhook/endpoint') return json({ endpoint: 'https://medihomini-line.vercel.app/api/webhook', active: o.webhookActive ?? true });
      if (u.pathname === '/v2/bot/message/quota') return json({ type: 'limited', value: 5000 });
      if (u.pathname === '/v2/bot/message/quota/consumption') return json({ totalUsage: o.used ?? 120 });
      if (u.pathname === '/v2/bot/message/push') return json({});
    }
    if (u.host === 'api.anthropic.com') {
      const model = decodeURIComponent(u.pathname.split('/').pop());
      return (o.goneModels ?? []).includes(model) ? json({ error: { type: 'not_found_error' } }, 404) : json({ id: model, type: 'model' });
    }
    if (u.host === 'api.stripe.com') {
      return json({ data: o.stripeHooks ?? [{ url: 'https://medihomini-line.vercel.app/api/stripe/webhook', status: 'enabled' }] });
    }
    return json({ message: 'unexpected' }, 404);
  };
  fn.calls = calls;
  return fn;
}

function pusher() {
  const sent = [];
  const push = async (to, messages) => sent.push({ to, text: messages[0].text });
  push.sent = sent;
  return push;
}

test('問題もやることもなければ、知らせない。1日1回だけ動き、日本時間の9時より前は動かない', async () => {
  const push = pusher();
  const fetchImpl = apis();
  assert.deepEqual(await runDailyCheck(t.db, { now: EARLY, env, fetchImpl, push }), { skipped: true });
  assert.deepEqual(await runDailyCheck(t.db, { now: NOON, env, fetchImpl, push }), { problems: 0, todos: 0, sent: false });
  assert.equal(push.sent.length, 0);
  assert.ok(fetchImpl.calls.some((c) => c.path === '/v1/models/claude-opus-5-5'), '使っているモデルを確かめる');
  assert.ok(fetchImpl.calls.some((c) => c.path === '/v1/models/claude-sonnet-5-5'));
  assert.deepEqual(await runDailyCheck(t.db, { now: NOON, env, fetchImpl, push }), { skipped: true }, '同じ日の2回目は動かない');
});

test('問題（Webhook・送信数・モデル・Stripe・環境変数・終わらない仕事・リリース後の取り違え）と、運営のやることを1通で知らせる', async () => {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', status: 'active' });
  await t.db.query("INSERT INTO line_users (line_user_id, organization_id, role) VALUES ('Uowner', $1, 'owner')", [org.id]);
  await t.db.query(
    "INSERT INTO member_requests (organization_id, job_posting_id, requested_by, request_key, status, created_at) VALUES ($1, $2, 'Uowner', 'k', 'working', now() - interval '7 hours')",
    [org.id, j.id],
  );
  await t.db.query(
    "INSERT INTO member_requests (organization_id, job_posting_id, requested_by, request_key, status) VALUES ($1, $2, 'Uowner', 'k2', 'failed')",
    [org.id, j.id],
  );
  await t.db.query(
    "INSERT INTO revision_requests (organization_id, job_posting_id, field_key, reason, requested_by, status, chosen_at) VALUES ($1, $2, 'title', 'request', 'Uowner', 'queued', now() - interval '2 days'), ($1, $2, 'duties', 'request', 'Uowner', 'queued', now() - interval '30 hours')",
    [org.id, j.id],
  );
  await t.db.query(
    "INSERT INTO monthly_runs (organization_id, month, status, refresh_job_ids, refresh_answer, refresh_answered_at) VALUES ($1, '2026-12-01', 'sent', '[1]'::jsonb, 'ok', now() - interval '2 days')",
    [org.id],
  );
  await t.db.query("INSERT INTO consult_messages (organization_id, line_user_id, role, content, escalated) VALUES ($1, 'Uowner', 'assistant', '担当に確認します', true)", [org.id]);

  const push = pusher();
  const e = { ...env, SCHEDULING_URL: '', RELEASED: 'true' };
  const r = await runDailyCheck(t.db, {
    now: NOON,
    env: e,
    fetchImpl: apis({ webhookActive: false, used: 4500, goneModels: ['claude-sonnet-5-5'], stripeHooks: [{ url: 'https://medihomini-line.vercel.app/api/stripe/webhook', status: 'disabled' }] }),
    push,
  });
  assert.deepEqual(r, { problems: 8, todos: 4, sent: true });
  assert.equal(push.sent.length, 1);
  assert.equal(push.sent[0].to, 'Uadmin');
  const text = push.sent[0].text;
  assert.match(text, /^【毎朝の点検】12\/22\n\n■ 問題（8件。すぐ確かめてください）\n/);
  for (const line of [
    '・Vercelの環境変数が入っていません：SCHEDULING_URL（打ち合わせの予約ページ）',
    '・LINEの「Webhookの利用」がオフになっています',
    '・今月のLINEの送信が上限の90%です（4,500／5,000通）',
    '・Claudeのモデル「claude-sonnet-5-5」が使えなくなっています',
    '・リリース後なのに、Stripeのキーがテスト環境のものです',
    '・StripeのWebhookの送信先が止まっています',
    '・リリース後なのに、規約が案のままです',
    '・頭脳の仕事が6時間以上終わっていません（1件）',
    '■ やること（4件）',
    '・反映待ちの改善案が2件あります（いちばん古いのは2日前）',
    '・新着表示のお願いが1件、まだ終わっていません',
    '・昨日から、相談を担当へ回したものが1件あります',
    '・昨日から、頭脳がつくれなかった仕事が1件あります',
  ]) {
    assert.ok(text.includes(line), `含む：${line}`);
  }
});

test('LINEのアクセストークンが使えないとき・Stripeに送信先がないときも知らせる', async () => {
  const push = pusher();
  const r = await runDailyCheck(t.db, { now: NOON, env, fetchImpl: apis({ lineToken: false, stripeHooks: [] }), push, force: true });
  assert.equal(r.problems, 2);
  assert.match(push.sent[0].text, /LINEのアクセストークンが使えません（401）/);
  assert.match(push.sent[0].text, /StripeにこのサービスのWebhookの送信先がありません/);
});
