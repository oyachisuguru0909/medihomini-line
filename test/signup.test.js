// 申し込み（申し込みページ → Stripeの支払い画面 → 支払い完了の通知 → 代表者に登録）を確かめる。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { formEncode, verifyStripeSignature } from '../lib/stripe.js';
import { handleSignup, handleSignupDone, resetSignupCache, SIGNUP_TEXTS } from '../lib/signup.js';
import { handleStripeWebhook, WELCOME_TEXT, NOT_OWNER_TEXT } from '../lib/stripe-webhook.js';
import { handleWebhook } from '../lib/webhook.js';
import { keywordReply } from '../lib/replies.js';
import { handleLiffSignupPage } from '../lib/liff-signup-page.js';
import { createOrganization, createInvite, redeemInvite, findMember } from '../lib/store.js';
import { ensureMemberRichMenu, resetMemberRichMenuCache } from '../lib/richmenu.js';
import { TERMS_VERSION } from '../lib/legal.js';
import { createTestDb, fakeLine } from './helpers.js';

const WHSEC = 'whsec_test';
const env = {
  LINE_CHANNEL_SECRET: 'line-secret',
  LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
  LIFF_ID: '2013274470-Lk9GuVNi',
  LIFF_SIGNUP_ID: '2013274470-Signup01',
  STRIPE_SECRET_KEY: 'sk_test_x',
  STRIPE_WEBHOOK_SECRET: WHSEC,
  ADMIN_LINE_USER_IDS: 'Uadmin',
};
const profiles = { Unew: '田中 一郎', Ustaff: '佐藤' };

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  await t.reset();
  resetSignupCache();
  resetMemberRichMenuCache();
});

/** LINEのにせものに、Stripeのにせものを足す */
function fakeApis({ prices = true, taxRates = true } = {}) {
  const line = fakeLine({ profiles });
  const stripeCalls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host !== 'api.stripe.com') return line(url, init);
    const call = { method: init.method, path: u.pathname, query: u.searchParams, body: new URLSearchParams(init.body ?? '') };
    stripeCalls.push(call);
    const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
    if (u.pathname === '/v1/prices' && init.method === 'POST') return json({ id: `price_new_${call.body.get('lookup_key')}` });
    if (u.pathname === '/v1/prices') {
      return json({ data: prices ? [{ id: 'price_m', lookup_key: 'medihomini_monthly' }, { id: 'price_s', lookup_key: 'medihomini_setup' }] : [] });
    }
    if (u.pathname === '/v1/products' && init.method === 'POST') return json({ id: `prod_${call.body.get('metadata[medihomini]')}` });
    if (u.pathname === '/v1/tax_rates' && init.method === 'POST') return json({ id: 'txr_new' });
    if (u.pathname === '/v1/tax_rates') {
      return json({ data: taxRates ? [{ id: 'txr_8', percentage: 8, inclusive: false, country: 'JP' }, { id: 'txr_10', percentage: 10, inclusive: false, country: 'JP' }] : [] });
    }
    if (u.pathname === '/v1/checkout/sessions') return json({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
    return json({ error: { message: 'unexpected' } }, 404);
  };
  fn.line = line;
  fn.stripeCalls = stripeCalls;
  return fn;
}

const NOW = Date.parse('2027-01-05T01:23:45.000Z');
const signup = async (userId, { e = env, apis = fakeApis(), idToken, agreed = true, termsVersion = TERMS_VERSION } = {}) => {
  const req = new Request('https://medihomini-line.vercel.app/api/signup', {
    method: 'POST',
    body: JSON.stringify({ idToken: idToken ?? `id-${userId}`, agreed, termsVersion }),
  });
  const res = await handleSignup(req, e, { fetch: apis, db: t.db, log: () => {}, now: NOW });
  return { status: res.status, body: await res.json(), apis };
};

const stripeEvent = (type, object) => ({ id: `evt_${Math.random()}`, type, data: { object } });
const signStripe = (payload, secret = WHSEC, ts = Math.floor(Date.now() / 1000)) =>
  `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex')}`;

async function deliver(event, { apis = fakeApis(), signature, e = env } = {}) {
  const payload = JSON.stringify(event);
  const req = new Request('https://medihomini-line.vercel.app/api/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': signature ?? signStripe(payload) },
    body: payload,
  });
  const logs = [];
  const res = await handleStripeWebhook(req, e, { fetch: apis, db: t.db, log: (...a) => logs.push(a) });
  return { status: res.status, text: await res.text(), apis, logs };
}

const completed = (userId, { sub = 'sub_1', cus = 'cus_1', org = '社会福祉法人テスト会', facility = 'テスト事業所' } = {}) =>
  stripeEvent('checkout.session.completed', {
    id: 'cs_test_1',
    mode: 'subscription',
    payment_status: 'paid',
    client_reference_id: userId,
    metadata: { line_user_id: userId, terms_version: TERMS_VERSION, terms_agreed_at: '2027-01-05T01:23:45.000Z' },
    customer: cus,
    subscription: sub,
    custom_fields: [
      { key: 'org_name', type: 'text', text: { value: org } },
      { key: 'facility_name', type: 'text', text: { value: facility } },
    ],
  });

test('Stripeへ送る値は a[b][0]=c の形にする', () => {
  const encoded = formEncode({ mode: 'subscription', line_items: [{ price: 'p', tax_rates: ['t'] }], skip: undefined });
  assert.equal(decodeURIComponent(encoded.toString()), 'mode=subscription&line_items[0][price]=p&line_items[0][tax_rates][0]=t');
});

test('Stripeからの通知の署名：正しいものだけ通し、古いもの・別の鍵のものは断る', () => {
  const body = '{"a":1}';
  assert.equal(verifyStripeSignature(body, signStripe(body), WHSEC), true);
  assert.equal(verifyStripeSignature(body, signStripe(body, 'whsec_other'), WHSEC), false);
  assert.equal(verifyStripeSignature(body, signStripe(body, WHSEC, Math.floor(Date.now() / 1000) - 3600), WHSEC), false);
  assert.equal(verifyStripeSignature(`${body} `, signStripe(body), WHSEC), false);
  const two = `${signStripe(body, 'whsec_old')},v1=${signStripe(body).split('v1=')[1]}`;
  assert.equal(verifyStripeSignature(body, two, WHSEC), true, '鍵の入れ替え中（署名が2つ）でも通る');
  assert.equal(verifyStripeSignature(body, null, WHSEC), false);
});

test('申し込み：月額と着手金に消費税10%を付けて、LINEのIDを入れた支払い画面をつくる', async () => {
  const { status, body, apis } = await signup('Unew');
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
  const create = apis.stripeCalls.find((c) => c.path === '/v1/checkout/sessions');
  const p = Object.fromEntries(create.body);
  assert.equal(p.mode, 'subscription');
  assert.equal(p.client_reference_id, 'Unew');
  assert.equal(p['line_items[0][price]'], 'price_m');
  assert.equal(p['line_items[1][price]'], 'price_s');
  assert.equal(p['line_items[0][tax_rates][0]'], 'txr_10', '8%ではなく10%');
  assert.equal(p['line_items[1][tax_rates][0]'], 'txr_10');
  assert.equal(p['custom_fields[0][label][custom]'], '法人名');
  assert.equal(p.success_url, 'https://medihomini-line.vercel.app/api/signup-done');
  assert.equal(p['metadata[terms_version]'], TERMS_VERSION, '同意した規約の版を持たせる');
  assert.equal(p['metadata[terms_agreed_at]'], '2027-01-05T01:23:45.000Z');
  assert.equal(p['subscription_data[metadata][terms_version]'], TERMS_VERSION);
  const prices = apis.stripeCalls.find((c) => c.path === '/v1/prices');
  assert.deepEqual(prices.query.getAll('lookup_keys[0]'), ['medihomini_monthly']);
});

test('申し込み：ログインが確かめられない・すでに会員・設定がない、はそれぞれ断る', async () => {
  assert.equal((await signup('Unew', { idToken: 'forged' })).status, 401);

  const org = await createOrganization(t.db, 'A');
  const invite = await createInvite(t.db, { organizationId: org.id, role: 'staff' });
  await redeemInvite(t.db, { code: invite.code, userId: 'Ustaff' });
  const already = await signup('Ustaff');
  assert.deepEqual(already.body, { ok: true, already: true, message: '「A」で、すでにご契約いただいています。' });
  assert.equal(already.apis.stripeCalls.length, 0);

  const noKey = await signup('Unew', { e: { ...env, STRIPE_SECRET_KEY: '' } });
  assert.equal(noKey.status, 503);
  assert.equal(noKey.body.message, SIGNUP_TEXTS.notReady);
});

test('申し込み：規約に同意していない・古い規約のページから来た、は支払い画面をつくらない', async () => {
  const noAgree = await signup('Unew', { agreed: false });
  assert.equal(noAgree.status, 400);
  assert.equal(noAgree.body.message, SIGNUP_TEXTS.needAgreement);
  assert.equal(noAgree.apis.stripeCalls.length, 0);

  const stale = await signup('Unew', { termsVersion: '2000-01-01' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.message, SIGNUP_TEXTS.termsUpdated);
  assert.equal(stale.apis.stripeCalls.length, 0);
});

test('申し込み：Stripeに料金と税率がなければ（本番に切り替えた直後）、決まった内容でつくってから支払い画面をつくる', async () => {
  const res = await signup('Unew', { apis: fakeApis({ prices: false, taxRates: false }) });
  assert.equal(res.status, 200);
  const posts = res.apis.stripeCalls.filter((c) => c.method === 'POST');
  const tax = posts.find((c) => c.path === '/v1/tax_rates');
  assert.equal(tax.body.get('percentage'), '10');
  assert.equal(tax.body.get('inclusive'), 'false');
  assert.equal(tax.body.get('country'), 'JP');
  const products = posts.filter((c) => c.path === '/v1/products').map((c) => c.body.get('name'));
  assert.deepEqual(products.sort(), ['メディホー mini 月額', 'メディホー mini 着手金']);
  const prices = posts.filter((c) => c.path === '/v1/prices');
  const monthly = prices.find((c) => c.body.get('lookup_key') === 'medihomini_monthly');
  assert.equal(monthly.body.get('unit_amount'), '9800');
  assert.equal(monthly.body.get('currency'), 'jpy');
  assert.equal(monthly.body.get('recurring[interval]'), 'month');
  const setup = prices.find((c) => c.body.get('lookup_key') === 'medihomini_setup');
  assert.equal(setup.body.get('unit_amount'), '30000');
  assert.equal(setup.body.get('recurring[interval]'), null);
  const create = res.apis.stripeCalls.find((c) => c.path === '/v1/checkout/sessions');
  assert.equal(create.body.get('line_items[0][price]'), 'price_new_medihomini_monthly');
  assert.equal(create.body.get('line_items[0][tax_rates][0]'), 'txr_new');
  assert.equal(create.body.get('line_items[1][price]'), 'price_new_medihomini_setup');
});

test('支払い完了：契約・事業所・代表者をつくり、会員用メニューに切り替えて、LINEでお知らせする', async () => {
  await ensureMemberRichMenu(t.db, { accessToken: 'x', image: Buffer.from('png'), fetchImpl: fakeLine() });
  const { status, text, apis } = await deliver(completed('Unew'));
  assert.equal(status, 200);
  assert.equal(text, 'created');
  const member = await findMember(t.db, 'Unew');
  assert.equal(member.organization_name, '社会福祉法人テスト会');
  assert.equal(member.role, 'owner');
  assert.equal(member.display_name, '田中 一郎');
  const [org] = await t.db.query('SELECT stripe_customer_id, stripe_subscription_id, status, terms_version, terms_agreed_at FROM organizations');
  assert.deepEqual(
    { ...org, terms_agreed_at: new Date(org.terms_agreed_at).toISOString() },
    { stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', status: 'active', terms_version: TERMS_VERSION, terms_agreed_at: '2027-01-05T01:23:45.000Z' },
    '同意した規約の版と日時を残す',
  );
  const [facility] = await t.db.query('SELECT name FROM facilities');
  assert.equal(facility.name, 'テスト事業所');
  assert.ok(apis.line.calls.some((c) => c.path === '/v2/bot/user/Unew/richmenu/richmenu-1'));
  assert.deepEqual(apis.line.pushes(), [{ to: 'Unew', messages: [{ type: 'text', text: WELCOME_TEXT('社会福祉法人テスト会') }] }]);
});

test('打ち合わせの予約ページ（SCHEDULING_URL）があれば、支払い後のお知らせとありがとうページに日時を選ぶリンクを出す', async () => {
  const url = 'https://www.jicoo.com/t/ominas/e/oO39RK4C';
  const { apis } = await deliver(completed('Unew'), { e: { ...env, SCHEDULING_URL: url } });
  const [push] = apis.line.pushes();
  assert.equal(push.messages[0].text, WELCOME_TEXT('社会福祉法人テスト会', url));
  assert.match(push.messages[0].text, /下のリンクから、ご都合のよい日時を選んでください。\nhttps:\/\/www\.jicoo\.com\/t\/ominas\/e\/oO39RK4C/);

  const page = async (e, q = '') => (await handleSignupDone(new Request(`https://medihomini-line.vercel.app/api/signup-done${q}`), e, { fetch: fakeLine() })).text();
  const withUrl = await page({ ...env, SCHEDULING_URL: url });
  assert.ok(withUrl.includes(`<a class="btn" href="${url}">打ち合わせの日時を選ぶ</a>`));
  assert.ok(!(await page(env)).includes('打ち合わせの日時を選ぶ'));
  assert.ok((await page(env)).includes('担当からLINEでご連絡します'));
  assert.ok(!(await page({ ...env, SCHEDULING_URL: url }, '?canceled=1')).includes('打ち合わせの日時を選ぶ'), '中止したときは出さない');
  assert.ok(!(await page({ ...env, SCHEDULING_URL: 'javascript:alert(1)' })).includes('打ち合わせの日時を選ぶ'), 'https以外は出さない');
});

test('支払い完了の通知が2回来ても、契約は1つだけで、お知らせも1回', async () => {
  await deliver(completed('Unew'));
  const again = await deliver(completed('Unew'));
  assert.equal(again.text, 'duplicate');
  assert.equal(again.apis.line.pushes().length, 0);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM organizations'))[0].n, 1);
});

test('別の契約の担当者が申し込んだら、契約はつくるが代表者は変えず、確認待ちのお知らせを送る', async () => {
  const org = await createOrganization(t.db, 'A');
  const invite = await createInvite(t.db, { organizationId: org.id, role: 'staff' });
  await redeemInvite(t.db, { code: invite.code, userId: 'Ustaff' });
  const { apis } = await deliver(completed('Ustaff', { org: 'B法人' }));
  assert.equal((await findMember(t.db, 'Ustaff')).organization_name, 'A');
  assert.deepEqual(apis.line.pushes()[0].messages[0].text, NOT_OWNER_TEXT);
});

test('支払いが止まったら停止中、戻ったら利用中、契約が終わったら解約にする', async () => {
  await deliver(completed('Unew'));
  const status = async () => (await t.db.query('SELECT status FROM organizations'))[0].status;
  await deliver(stripeEvent('invoice.payment_failed', { customer: 'cus_1' }));
  assert.equal(await status(), 'paused');
  await deliver(stripeEvent('invoice.paid', { customer: 'cus_1' }));
  assert.equal(await status(), 'active');
  await deliver(stripeEvent('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_1' }));
  assert.equal(await status(), 'canceled');
  await deliver(stripeEvent('invoice.paid', { customer: 'cus_1' }));
  assert.equal(await status(), 'canceled', '解約したあとは戻さない');
});

test('署名のない（にせの）通知は断り、何も変えない', async () => {
  const res = await deliver(completed('Unew'), { signature: 't=1,v1=00' });
  assert.equal(res.status, 400);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM organizations'))[0].n, 0);
});

test('リリース後の［料金・申し込み］の［申し込む］は、申し込みページ（LIFF）を開く', () => {
  const [, button] = keywordReply('料金・申し込み', { RELEASED: 'true', LIFF_SIGNUP_ID: '2013274470-Signup01' });
  assert.equal(button.template.actions[0].uri, 'https://liff.line.me/2013274470-Signup01');
});

test('申し込みページは、金額と大事な条件を見せ、規約への同意（チェック）を取ってから支払い画面へ進む', async () => {
  const res = handleLiffSignupPage(new Request('https://x/api/liff/signup'), env);
  const html = await res.text();
  for (const s of ['9,800円（税別）', '30,000円（税別）', '43,780円（税込）', '10,780円（税込）', '契約期間は12か月', '途中で解約することはできません', '保証するサービスではありません']) {
    assert.ok(html.includes(s), s);
  }
  assert.match(html, /<input type="checkbox" id="agree">/);
  assert.match(html, /<button id="pay" class="btn" type="button" disabled>同意してお支払いへ進む<\/button>/, 'チェックするまで押せない');
  for (const href of ['/terms', '/privacy', '/tokushoho']) assert.ok(html.includes(`href="${href}"`), href);
  assert.ok(html.includes(JSON.stringify(TERMS_VERSION)), '同意する規約の版を送る');
  assert.equal(handleLiffSignupPage(new Request('https://x/'), {}).status, 503);
});

test('管理者の「申込リンク」と「自分の登録を解除」（申し込みのテスト用）', async () => {
  const sign = (body) => createHmac('sha256', env.LINE_CHANNEL_SECRET).update(body).digest('base64');
  const send = async (text) => {
    const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rt', source: { type: 'user', userId: 'Uadmin' }, message: { type: 'text', text } }] });
    const line = fakeLine();
    await handleWebhook(new Request('https://x/api/webhook', { method: 'POST', headers: { 'x-line-signature': sign(body) }, body }), env, { fetch: line, db: t.db, log: () => {} });
    return { reply: line.replies()[0][0].text, line };
  };
  assert.match((await send('申込リンク')).reply, /https:\/\/liff\.line\.me\/2013274470-Signup01/);
  assert.equal((await send('自分の登録を解除')).reply, '会員には登録されていません。');

  const org = await createOrganization(t.db, 'テスト');
  const invite = await createInvite(t.db, { organizationId: org.id, role: 'owner' });
  await redeemInvite(t.db, { code: invite.code, userId: 'Uadmin' });
  const { reply, line } = await send('自分の登録を解除');
  assert.equal(reply, '会員の登録を外しました。契約前のメニューに戻ります。');
  assert.equal(await findMember(t.db, 'Uadmin'), null);
  assert.ok(line.calls.some((c) => c.method === 'DELETE' && c.path === '/v2/bot/user/Uadmin/richmenu'));
});
