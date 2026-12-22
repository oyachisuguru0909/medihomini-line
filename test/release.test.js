// リリースの準備の一覧（カルテのページ。読むだけ）を確かめる。データベースはPGlite、LINE・Stripeはにせもの。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createOrganization } from '../lib/store.js';
import { handleAdminApi } from '../lib/admin.js';
import { releaseChecklist } from '../lib/release.js';
import { createTestDb, fakeLine, routeFetch } from './helpers.js';

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

function fakeStripe(endpoints = []) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ method: init.method ?? 'GET', path: new URL(url).pathname });
    if (new URL(url).pathname === '/v1/webhook_endpoints') return new Response(JSON.stringify({ data: endpoints }));
    return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

test('テスト環境のキー・案の規約・テスト用の契約・RELEASEDなしは「残り」として出す（何も変えない）', async () => {
  await createOrganization(t.db, 'テスト福祉会');
  await createOrganization(t.db, '社会福祉法人ひかり');
  const stripe = fakeStripe([{ url: 'https://medihomini-line.vercel.app/api/stripe/webhook', status: 'enabled' }]);
  const items = await releaseChecklist(t.db, { env: { STRIPE_SECRET_KEY: 'sk_test_x', SCHEDULING_URL: 'https://example.com/s', ANTHROPIC_API_KEY: 'sk-ant' }, fetchImpl: stripe });
  const byLabel = Object.fromEntries(items.map((i) => [i.label, i]));
  assert.equal(byLabel['Stripeが本番のキーになっている'].ok, false);
  assert.match(byLabel['Stripeが本番のキーになっている'].hint, /税率・商品・料金は、仕組みが自動でつくります/);
  assert.equal(byLabel['StripeのWebhookの送信先がある（テスト環境）'].ok, true);
  assert.equal(byLabel['規約が確定版になっている'].ok, false);
  assert.match(byLabel['規約が確定版になっている'].hint, /電話番号・メールアドレス・管轄の裁判所・制定日/);
  assert.equal(byLabel['テスト用の契約が残っていない'].ok, false);
  assert.match(byLabel['テスト用の契約が残っていない'].hint, /「テスト福祉会」/);
  assert.doesNotMatch(byLabel['テスト用の契約が残っていない'].hint, /ひかり/);
  assert.equal(byLabel['打ち合わせの予約ページ（SCHEDULING_URL）が入っている'].ok, true);
  assert.equal(byLabel['RELEASED=true（契約前メニューの返事を仕組みに切り替える）'].ok, false);
  assert.ok(stripe.calls.every((c) => c.method === 'GET'), 'Stripeには読むだけ');
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM organizations'))[0].n, 2, '何も消さない');
});

test('本番のキーでWebhookがないときと、カルテのページからの呼び出し（管理者だけ）', async () => {
  const items = await releaseChecklist(t.db, { env: { STRIPE_SECRET_KEY: 'sk_live_x', RELEASED: 'true' }, fetchImpl: fakeStripe([{ url: 'https://x/api/stripe/webhook', status: 'disabled' }]) });
  const byLabel = Object.fromEntries(items.map((i) => [i.label, i]));
  assert.equal(byLabel['Stripeが本番のキーになっている'].ok, true);
  assert.equal(byLabel['Stripeが本番のキーになっている'].hint, '');
  assert.equal(byLabel['StripeのWebhookの送信先がある（本番）'].ok, false);
  assert.equal(byLabel['テスト用の契約が残っていない'].ok, true);
  assert.equal(byLabel['RELEASED=true（契約前メニューの返事を仕組みに切り替える）'].ok, true);

  const env = { LINE_CHANNEL_ACCESS_TOKEN: 'line-token', LIFF_ID: '2013274470-Lk9GuVNi', ADMIN_LINE_USER_IDS: 'Uadmin', STRIPE_SECRET_KEY: 'sk_test_x' };
  const apis = routeFetch({ line: fakeLine({ profiles: { Uadmin: '管理者', Uother: '会員' } }), stripe: fakeStripe([]) });
  const call = async (idToken) => {
    const res = await handleAdminApi(new Request('https://x/api/app/admin', { method: 'POST', body: JSON.stringify({ idToken, action: 'release' }) }), env, { db: t.db, fetch: apis, log: () => {} });
    return { status: res.status, body: await res.json() };
  };
  const ok = await call('id-Uadmin');
  assert.equal(ok.status, 200);
  assert.ok(ok.body.items.some((i) => i.label === 'StripeのWebhookの送信先がある（テスト環境）' && !i.ok));
  const karte = await (await handleAdminApi(new Request('https://x', { method: 'POST', body: JSON.stringify({ idToken: 'id-Uadmin', action: 'karte' }) }), env, { db: t.db, fetch: apis, log: () => {} })).json();
  assert.equal(karte.released, false);
  const denied = await call('id-Uother');
  assert.equal(denied.status, 403);
});
