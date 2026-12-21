// 支払い方（毎月払い／1年分まとめて払い）・13か月目からの自動更新・更新のお知らせ・解約の受け付けと、
// AIの使用の上限（見直しは月4回。仕組みからの改善案は選んで反映したら1回、仕組みからの改善案の止め方、使用額のお知らせ）を確かめる。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleSignup, resetSignupCache } from '../lib/signup.js';
import { handleStripeWebhook, WELCOME_TEXT, ANNUAL_NOTE } from '../lib/stripe-webhook.js';
import { handleWebhook } from '../lib/webhook.js';
import { sendRenewalNotices, CONTRACT_TEXTS, renewalDate } from '../lib/contract.js';
import { checkUsageAlerts, monthSpendYen, usageYen } from '../lib/usage.js';
import { runWeeklyReports } from '../lib/weekly.js';
import { REVISION_TEXTS, memberRevisionsUsed } from '../lib/revisions.js';
import { FIELDS } from '../lib/brain/manuscript.js';
import { TERMS_VERSION } from '../lib/legal.js';
import { createOrganization, findMember } from '../lib/store.js';
import { saveFacility, saveJobPosting } from '../lib/karte.js';
import { createTestDb, fakeLine, fakeBatches, succeeded, routeFetch } from './helpers.js';

const BASE = 'https://medihomini-line.vercel.app';
const SECRET = 'line-secret';
const WHSEC = 'whsec_test';
const env = {
  LINE_CHANNEL_SECRET: SECRET,
  LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
  LIFF_ID: '2013274470-Lk9GuVNi',
  ADMIN_LINE_USER_IDS: 'Uadmin',
  ANTHROPIC_API_KEY: 'sk-ant-test',
  STRIPE_SECRET_KEY: 'sk_test_x',
  STRIPE_WEBHOOK_SECRET: WHSEC,
};

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  await t.reset();
  resetSignupCache();
});

/** Stripeのにせもの（呼ばれた内容を残す）。subs は取り出す定期課金の中身 */
function fakeStripe({ annualExists = false, subs = {} } = {}) {
  const calls = [];
  const created = { products: 0, prices: 0, subscriptions: new Map() };
  const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const body = new URLSearchParams(init.body ?? '');
    const idem = init.headers?.['Idempotency-Key'] ?? null;
    calls.push({ method: init.method ?? 'GET', path: u.pathname, query: u.searchParams, body: Object.fromEntries(body), idem });
    const p = u.pathname;
    if (p === '/v1/prices' && (init.method ?? 'GET') === 'GET') {
      const keys = u.searchParams.getAll('lookup_keys[0]').concat(u.searchParams.getAll('lookup_keys[1]'));
      if (keys.includes('medihomini_annual')) return json({ data: annualExists ? [{ id: 'price_a', lookup_key: 'medihomini_annual' }] : [] });
      return json({ data: [{ id: 'price_m', lookup_key: 'medihomini_monthly' }, { id: 'price_s', lookup_key: 'medihomini_setup' }] });
    }
    if (p === '/v1/prices/price_m') return json({ id: 'price_m', unit_amount: 9800, currency: 'jpy', product: 'prod_m' });
    if (p === '/v1/products' && init.method === 'POST') return json({ id: 'prod_a' }, (created.products += 1) && 200);
    if (p === '/v1/prices' && init.method === 'POST') return json({ id: 'price_a' }, (created.prices += 1) && 200);
    if (p === '/v1/tax_rates') return json({ data: [{ id: 'txr_10', percentage: 10, inclusive: false, country: 'JP' }] });
    if (p === '/v1/checkout/sessions') return json({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' });
    if (p === '/v1/payment_intents/pi_1') return json({ id: 'pi_1', payment_method: 'pm_1' });
    if (p === '/v1/customers/cus_a' && init.method === 'POST') return json({ id: 'cus_a' });
    if (p === '/v1/subscriptions' && init.method === 'POST') {
      // 同じ鍵の依頼は、同じ結果を返す（Stripeの idempotency）
      if (!created.subscriptions.has(idem)) created.subscriptions.set(idem, { id: `sub_r${created.subscriptions.size + 1}`, trial_end: Number(body.get('trial_end')), status: 'trialing' });
      return json(created.subscriptions.get(idem));
    }
    const sub = p.match(/^\/v1\/subscriptions\/(\w+)$/);
    if (sub && (init.method ?? 'GET') === 'GET') return json(subs[sub[1]] ?? { error: { message: 'no' } }, subs[sub[1]] ? 200 : 404);
    if (sub && init.method === 'POST') {
      const s0 = subs[sub[1]];
      const cancelAt = body.get('cancel_at') ? Number(body.get('cancel_at')) : body.get('cancel_at_period_end') === 'true' ? s0.items.data[0].current_period_end : null;
      return json({ ...s0, cancel_at: cancelAt, cancel_at_period_end: body.get('cancel_at_period_end') === 'true' });
    }
    return json({ error: { message: `unexpected ${p}` } }, 404);
  };
  fn.calls = calls;
  fn.created = created;
  return fn;
}

const apis = (stripe = fakeStripe(), answer = () => succeeded('【案1】\nA案\n\n【案2】\nB案\n\n【案3】\nC案')) =>
  routeFetch({ line: fakeLine({ profiles: { Unew: '田中 一郎', Uowner: '山田', Ustaff: '佐藤' } }), claude: fakeBatches({ answer, endedAfterChecks: 1 }), stripe });

const signup = async (userId, plan, fetch) => {
  const req = new Request(`${BASE}/api/signup`, { method: 'POST', body: JSON.stringify({ idToken: `id-${userId}`, agreed: true, termsVersion: TERMS_VERSION, ...(plan ? { plan } : {}) }) });
  const res = await handleSignup(req, env, { fetch, db: t.db, log: () => {}, now: Date.parse('2027-01-05T01:23:45.000Z') });
  return res.json();
};

const signStripe = (payload) => {
  const ts = Math.floor(Date.now() / 1000);
  return `t=${ts},v1=${createHmac('sha256', WHSEC).update(`${ts}.${payload}`).digest('hex')}`;
};
async function deliver(object, fetch) {
  const payload = JSON.stringify({ id: `evt_${Math.random()}`, type: 'checkout.session.completed', data: { object } });
  const res = await handleStripeWebhook(new Request(`${BASE}/api/stripe/webhook`, { method: 'POST', headers: { 'stripe-signature': signStripe(payload) }, body: payload }), env, { fetch, db: t.db, log: () => {} });
  return { status: res.status, text: await res.text() };
}

// ───── 申し込み ─────

test('申し込み：選ばなければ毎月払い（定期課金）。1年分まとめて払いは1回払い＋分割可＋カード保存、1年分の料金はなければつくる', async () => {
  const stripe = fakeStripe();
  const fetch = apis(stripe);
  assert.equal((await signup('Unew', null, fetch)).url, 'https://checkout.stripe.com/c/pay/cs_1');
  const monthly = stripe.calls.find((c) => c.path === '/v1/checkout/sessions').body;
  assert.equal(monthly.mode, 'subscription');
  assert.equal(monthly['metadata[plan]'], 'monthly');
  assert.equal(monthly['line_items[0][price]'], 'price_m');

  await signup('Unew', 'annual', fetch);
  const annual = stripe.calls.filter((c) => c.path === '/v1/checkout/sessions')[1].body;
  assert.equal(annual.mode, 'payment');
  assert.equal(annual['line_items[0][price]'], 'price_a', '12か月分');
  assert.equal(annual['line_items[1][price]'], 'price_s', '着手金');
  assert.equal(annual['line_items[0][tax_rates][0]'], 'txr_10');
  assert.equal(annual['payment_method_options[card][installments][enabled]'], 'true', 'カード会社の分割払いを選べる');
  assert.equal(annual['payment_intent_data[setup_future_usage]'], 'off_session', '13か月目からの自動更新のためにカードを保存');
  assert.equal(annual.customer_creation, 'always');
  assert.equal(annual['metadata[plan]'], 'annual');
  assert.equal(annual['payment_intent_data[metadata][line_user_id]'], 'Unew');
  // 1年分の料金：月額×12でつくる（同じ依頼を二重に送ってもよいように鍵をつける）
  const price = stripe.calls.find((c) => c.path === '/v1/prices' && c.method === 'POST');
  assert.equal(price.body.unit_amount, '117600');
  assert.equal(price.body.lookup_key, 'medihomini_annual');
  assert.equal(price.idem, 'medihomini-annual-price-v1-9800');
  assert.equal(stripe.calls.find((c) => c.path === '/v1/products').idem, 'medihomini-annual-product-v1');
  // 2回目からは、つくらずに使い回す
  await signup('Unew', 'annual', fetch);
  assert.equal(stripe.created.prices, 1);
});

test('1年分まとめて払いの支払い完了：最初のカードで13か月目からの自動更新をつくり（二重にしない）、契約に1年分の支払いを残す', async () => {
  const stripe = fakeStripe({ annualExists: true });
  const fetch = apis(stripe);
  const created = Math.floor(Date.parse('2027-01-05T01:23:45.000Z') / 1000);
  const session = {
    id: 'cs_a1',
    object: 'checkout.session',
    mode: 'payment',
    payment_status: 'paid',
    created,
    client_reference_id: 'Unew',
    customer: 'cus_a',
    payment_intent: 'pi_1',
    metadata: { line_user_id: 'Unew', plan: 'annual', terms_version: TERMS_VERSION, terms_agreed_at: '2027-01-05T01:23:45.000Z' },
    custom_fields: [{ key: 'org_name', type: 'text', text: { value: '社会福祉法人ひまわり' } }],
  };
  assert.deepEqual(await deliver(session, fetch), { status: 200, text: 'created' });
  const sub = stripe.calls.find((c) => c.path === '/v1/subscriptions');
  assert.equal(sub.body.customer, 'cus_a');
  assert.equal(sub.body['items[0][price]'], 'price_m');
  assert.equal(sub.body['items[0][tax_rates][0]'], 'txr_10');
  assert.equal(sub.body.default_payment_method, 'pm_1');
  assert.equal(Number(sub.body.trial_end), Math.floor(Date.parse('2028-01-05T01:23:45.000Z') / 1000), '12か月後から毎月の請求');
  assert.equal(sub.idem, 'renewal-sub-cs_a1');
  assert.equal(stripe.calls.find((c) => c.path === '/v1/customers/cus_a').body['invoice_settings[default_payment_method]'], 'pm_1');
  const [org] = await t.db.query('SELECT plan, paid_through::text AS paid_through, stripe_subscription_id FROM organizations');
  assert.deepEqual(org, { plan: 'annual', paid_through: '2028-01-04', stripe_subscription_id: 'sub_r1' });
  assert.equal((await findMember(t.db, 'Unew')).role, 'owner');
  const push = fetch.line.pushes().at(-1);
  assert.equal(push.messages[0].text, WELCOME_TEXT('社会福祉法人ひまわり', null, ANNUAL_NOTE('2028/1/4', '2028/1/5')));
  assert.match(push.messages[0].text, /1年分（2028\/1\/4まで）をお受けしました。2028\/1\/5からは毎月10,780円（税込）/);
  // 同じ通知がもう一度来ても、自動更新も契約も1つのまま
  assert.deepEqual(await deliver(session, fetch), { status: 200, text: 'duplicate' });
  assert.equal(stripe.created.subscriptions.size, 1);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM organizations'))[0].n, 1);
});

// ───── 更新のお知らせ・解約 ─────

async function contract({ plan = 'monthly', createdAt = '2026-01-10T03:00:00Z', paidThrough = null } = {}) {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  await t.db.query(
    "UPDATE organizations SET plan = $2, created_at = $3, paid_through = $4::date, stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_1' WHERE id = $1",
    [org.id, plan, createdAt, paidThrough],
  );
  await t.db.query("INSERT INTO line_users (line_user_id, display_name, organization_id, role) VALUES ('Uowner', '山田', $1, 'owner'), ('Ustaff', '佐藤', $1, 'staff')", [org.id]);
  return org;
}

test('更新のお知らせ：満了の30日前から、代表者に1回だけ。1年分まとめて払いは払い済みの翌日から自動更新', async () => {
  const org = await contract();
  assert.equal(renewalDate({ plan: 'monthly', created_at: '2026-01-10T03:00:00Z' }), '2027-01-10');
  assert.equal(renewalDate({ plan: 'annual', paid_through: '2028-01-04', created_at: '2027-01-05T01:00:00Z' }), '2028-01-05');
  const fetch = apis();
  const push = async (to, messages) => fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, messages }) });
  assert.deepEqual(await sendRenewalNotices(t.db, { now: new Date('2026-12-10T00:00:00Z'), push }), { sent: 0 }, '31日前はまだ');
  assert.deepEqual(await sendRenewalNotices(t.db, { now: new Date('2026-12-11T00:00:00Z'), push }), { sent: 1 });
  const [p] = fetch.line.pushes();
  assert.equal(p.to, 'Uowner', '代表者だけ');
  assert.equal(p.messages[0].text, CONTRACT_TEXTS.renewal('2027年1月9日', '2027年1月10日'));
  assert.deepEqual(await sendRenewalNotices(t.db, { now: new Date('2026-12-12T00:00:00Z'), push }), { sent: 0 }, '2回目は送らない');
  void org;
});

test('解約受付：12か月目までは12か月目の終わりに、それ以降は今の月の終わりに終える。代表者に知らせ、取り消しもできる', async () => {
  const org = await contract();
  const start = Math.floor(Date.parse('2026-01-10T03:00:00Z') / 1000);
  const boundary = Math.floor(Date.parse('2027-01-10T03:00:00Z') / 1000);
  const stripe = fakeStripe({ subs: { sub_1: { id: 'sub_1', start_date: start, metadata: { plan: 'monthly' }, items: { data: [{ current_period_end: Math.floor(Date.parse('2027-03-10T03:00:00Z') / 1000) }] } } } });
  const fetch = apis(stripe);
  const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
  const say = async (text) => {
    const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rt', source: { type: 'user', userId: 'Uadmin' }, message: { type: 'text', text } }] });
    await handleWebhook(new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body }), env, { fetch, db: t.db, log: () => {}, waitUntil: () => {} });
    return fetch.line.replies().at(-1)[0].text;
  };
  // いま（テストの実行日）は2026-01-10から12か月以内とは限らないので、Stripeの返事で終わる日を決める
  const reply = await say(`解約受付 #${org.id}`);
  const post = stripe.calls.find((c) => c.method === 'POST' && c.path === '/v1/subscriptions/sub_1');
  if (Date.now() / 1000 < boundary) {
    assert.equal(Number(post.body.cancel_at), boundary, '12か月目の終わり');
    assert.equal(reply, CONTRACT_TEXTS.canceledAdmin(org.id, '社会福祉法人テスト会', '2027年1月10日'));
  } else {
    assert.equal(post.body.cancel_at_period_end, 'true', '今の月の終わり');
    assert.equal(reply, CONTRACT_TEXTS.canceledAdmin(org.id, '社会福祉法人テスト会', '2027年3月10日'));
  }
  const toOwner = fetch.line.pushes().at(-1);
  assert.equal(toOwner.to, 'Uowner');
  assert.match(toOwner.messages[0].text, /^解約のお申し出を受け付けました。/);
  const [row] = await t.db.query('SELECT cancel_at IS NOT NULL AS c, cancel_requested_at IS NOT NULL AS r FROM organizations');
  assert.deepEqual(row, { c: true, r: true });
  // 取り消し
  assert.equal(await say(`解約取消 ${org.id}`), CONTRACT_TEXTS.undoneAdmin(org.id, '社会福祉法人テスト会'));
  assert.equal((await t.db.query('SELECT cancel_at FROM organizations'))[0].cancel_at, null);
  assert.equal(await say('解約受付 999'), CONTRACT_TEXTS.notFound(999));
  // ほかの人には使えない
  const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rt', source: { type: 'user', userId: 'Uowner' }, message: { type: 'text', text: `解約受付 ${org.id}` } }] });
  const before = stripe.calls.length;
  await handleWebhook(new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body }), env, { fetch, db: t.db, log: () => {}, waitUntil: () => {} });
  assert.equal(stripe.calls.length, before, '会員の「解約受付」ではStripeを動かさない');
});

// ───── AIの使用の上限 ─────

const MANUSCRIPT = Object.fromEntries(FIELDS.map((f) => [f.key, f.key === 'appeal' ? '<div><p>✔ 月給24万円〜</p></div>' : `${f.label}の本文`]));
async function jobSeed() {
  const org = await contract({ createdAt: new Date().toISOString() });
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', status: 'active' });
  await t.db.query('INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, $2::jsonb)', [j.id, JSON.stringify(MANUSCRIPT)]);
  return { org, j };
}

test('毎週・毎月の改善案は、選んで反映すると見直しの回数を1回使う。使い切ったら選べず、週次の改善案もつくらない', async () => {
  const { org, j } = await jobSeed();
  const proposal = async (origin) =>
    (await t.db.query(
      `INSERT INTO revision_requests (organization_id, job_posting_id, base_manuscript_id, field_key, reason, requested_by, origin, status, options, proposed_at)
       VALUES ($1, $2, (SELECT id FROM manuscripts LIMIT 1), 'title', $3, 'system', $3, 'proposed', '["A案","B案","C案"]'::jsonb, now()) RETURNING id`,
      [org.id, j.id, origin],
    ))[0].id;
  const fetch = apis();
  const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
  const tap = async (data, e = env) => {
    const body = JSON.stringify({ events: [{ type: 'postback', replyToken: 'rt', source: { type: 'user', userId: 'Ustaff' }, postback: { data } }] });
    const pending = [];
    await handleWebhook(new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body }), e, { fetch, db: t.db, log: () => {}, waitUntil: (p) => pending.push(p), sleep: async () => {} });
    await Promise.all(pending);
    return fetch.line.replies().at(-1);
  };
  const weekly = await proposal('weekly');
  assert.equal((await tap(`m=pick&r=${weekly}&i=0`))[0].template.text, REVISION_TEXTS.confirmCount(1, 'すまいる清須・児童指導員（正職員）', '訴求文タイトル', 4));
  assert.equal(await memberRevisionsUsed(t.db, org.id), 0, '選ぶ前は数えない');
  assert.equal((await tap(`m=apply&r=${weekly}&i=0`))[0].text, REVISION_TEXTS.accepted);
  assert.equal(await memberRevisionsUsed(t.db, org.id), 1, '選んで反映したら1回');

  // 使い切ったら（上限1回）選べない。案はそのまま残る
  const one = { ...env, REVISION_MONTHLY_LIMIT: '1' };
  const monthly = await proposal('monthly');
  assert.equal((await tap(`m=pick&r=${monthly}&i=0`, one))[0].text, REVISION_TEXTS.limitPick(1));
  assert.equal((await tap(`m=apply&r=${monthly}&i=0`, one))[0].text, REVISION_TEXTS.limitPick(1));
  assert.equal((await t.db.query('SELECT status FROM revision_requests WHERE id = $1', [monthly]))[0].status, 'proposed');

  // 効果不良の求人があっても、週次の改善案はつくらない（選べないため）。レポートにその旨を書く
  await t.db.query("UPDATE revision_requests SET status = 'canceled' WHERE id = $1", [monthly]);
  const now = new Date();
  const lastWeek = (() => { const d = new Date(now.getTime() + 9 * 3600000); d.setUTCDate(d.getUTCDate() - d.getUTCDay() - 7); return d.toISOString().slice(0, 10); })();
  const prev = new Date(Date.parse(`${lastWeek}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  await t.db.query("INSERT INTO job_metrics (job_posting_id, media, week_start, views, applications) VALUES ($1, 'jobmedley', $2::date, 30, 0), ($1, 'jobmedley', $3::date, 30, 0)", [j.id, lastWeek, prev]);
  const push = async (to, messages) => fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, messages }) });
  await runWeeklyReports(t.db, { now, env: one, push, log: () => {}, fetchImpl: fetch, sleep: async () => {}, force: true });
  assert.match(fetch.line.pushes().at(-1).messages[0].text, /応募が2週続けて0件です。今月の見直しの回数を使い切っているため、改善案は来月お送りします。/);
  assert.equal(fetch.claude.created().length, 0);
});

test('使用額：原稿・改善案・月報を足し、8割と上限で運営に1回ずつ知らせる。上限に届いた契約は週次の改善案をつくらない', async () => {
  const { org, j } = await jobSeed();
  // 出力10万トークン＝約155円（バッチ料金）
  assert.equal(Math.round(usageYen({ input_tokens: 0, output_tokens: 100_000 })), 155);
  await t.db.query("INSERT INTO revision_requests (organization_id, job_posting_id, field_key, reason, requested_by, status, usage) VALUES ($1, $2, 'title', 'more', 'Uowner', 'applied', $3::jsonb)", [org.id, j.id, JSON.stringify({ input_tokens: 0, output_tokens: 800_000 })]);
  assert.equal(await monthSpendYen(t.db, org.id), 1240);
  const fetch = apis();
  const push = async (to, messages) => fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, messages }) });
  assert.deepEqual(await checkUsageAlerts(t.db, { env, push, force: true }), { alerts: 1 });
  assert.match(fetch.line.pushes().at(-1).messages[0].text, /上限の8割を超えました（約1240円／上限1500円）/);
  assert.deepEqual(await checkUsageAlerts(t.db, { env, push, force: true }), { alerts: 0 }, '同じ月に2回は知らせない');
  await t.db.query("UPDATE revision_requests SET usage = $1::jsonb", [JSON.stringify({ input_tokens: 0, output_tokens: 1_000_000 })]);
  assert.deepEqual(await checkUsageAlerts(t.db, { env, push, force: true }), { alerts: 1 });
  assert.match(fetch.line.pushes().at(-1).messages[0].text, /上限に届きました（約1550円／上限1500円）。今月は、仕組みからの改善案/);
  // 効果不良の求人があっても、改善案はつくらない（レポートは送る）
  const now = new Date();
  const lastWeek = (() => { const d = new Date(now.getTime() + 9 * 3600000); d.setUTCDate(d.getUTCDate() - d.getUTCDay() - 7); return d.toISOString().slice(0, 10); })();
  const prev = new Date(Date.parse(`${lastWeek}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  await t.db.query("INSERT INTO job_metrics (job_posting_id, media, week_start, views, applications) VALUES ($1, 'jobmedley', $2::date, 30, 0), ($1, 'jobmedley', $3::date, 30, 0)", [j.id, lastWeek, prev]);
  const r = await runWeeklyReports(t.db, { now, env, push, log: () => {}, fetchImpl: fetch, sleep: async () => {}, force: true });
  assert.equal(r.sent, 1);
  const report = fetch.line.pushes().at(-1).messages[0].text;
  assert.match(report, /応募が2週続けて0件です。$/m, '改善案のお知らせは書かない');
  assert.equal((await t.db.query("SELECT count(*)::int AS n FROM revision_requests WHERE origin = 'weekly'"))[0].n, 0);
});

test('仕組みからの改善案：前の案に返事がない求人・直して2週間たっていない求人にはつくらず、レポートにその旨を書く', async () => {
  const { org, j } = await jobSeed();
  const now = new Date();
  const lastWeek = (() => { const d = new Date(now.getTime() + 9 * 3600000); d.setUTCDate(d.getUTCDate() - d.getUTCDay() - 7); return d.toISOString().slice(0, 10); })();
  const prev = new Date(Date.parse(`${lastWeek}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  await t.db.query("INSERT INTO job_metrics (job_posting_id, media, week_start, views, applications) VALUES ($1, 'jobmedley', $2::date, 30, 0), ($1, 'jobmedley', $3::date, 30, 0)", [j.id, lastWeek, prev]);
  await t.db.query("INSERT INTO revision_requests (organization_id, job_posting_id, field_key, reason, requested_by, origin, status, options) VALUES ($1, $2, 'title', 'monthly', 'system', 'monthly', 'proposed', '[\"A\"]'::jsonb)", [org.id, j.id]);
  const fetch = apis();
  const push = async (to, messages) => fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, messages }) });
  await runWeeklyReports(t.db, { now, env, push, log: () => {}, fetchImpl: fetch, sleep: async () => {}, force: true });
  assert.match(fetch.line.pushes().at(-1).messages[0].text, /応募が2週続けて0件です。前にお送りした改善案から選べます。/);
  await t.db.query("UPDATE revision_requests SET status = 'applied'");
  await t.db.query("UPDATE job_postings SET last_edited_at = (now() AT TIME ZONE 'Asia/Tokyo')::date - 3");
  await runWeeklyReports(t.db, { now, env, push, log: () => {}, fetchImpl: fetch, sleep: async () => {}, force: true });
  assert.match(fetch.line.pushes().at(-1).messages[0].text, /応募が2週続けて0件です。直してから2週間は、効果を見ています。/);
  assert.equal(fetch.claude.created().length, 0);
});
