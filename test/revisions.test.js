// 会員の［ジョブメドレー管理］（原稿の見直し）・カードの変更・支払いのお知らせ・定期実行を、入口から通しで確かめる。
// データベースはPGlite、LINE・Claude（バッチ）・Stripeはにせもの。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook } from '../lib/webhook.js';
import { handleCard, CARD_TEXTS } from '../lib/card.js';
import { handleStripeWebhook } from '../lib/stripe-webhook.js';
import { handleBrainCron } from '../lib/cron.js';
import { REVISION_TEXTS, keepValidOptions } from '../lib/revisions.js';
import { FIELDS } from '../lib/brain/manuscript.js';
import { createOrganization } from '../lib/store.js';
import { saveFacility, saveJobPosting } from '../lib/karte.js';
import { createTestDb, fakeLine, fakeBatches, succeeded, routeFetch } from './helpers.js';

const SECRET = 'line-secret';
const BASE = 'https://medihomini-line.vercel.app';
const env = {
  LINE_CHANNEL_SECRET: SECRET,
  LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
  ADMIN_LINE_USER_IDS: 'Uadmin',
  ANTHROPIC_API_KEY: 'sk-ant-test',
  STRIPE_SECRET_KEY: 'sk_test_x',
  STRIPE_WEBHOOK_SECRET: 'whsec_test',
};

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

const OPTIONS = '【案1】\n未経験から療育のプロへ。先輩とペアで始められます\n\n【案2】\n子どもの「できた」を一緒に喜べる仕事です\n\n【案3】\n年間休日115日。運動療育に力を入れる放課後デイ';
const MANUSCRIPT = Object.fromEntries(FIELDS.map((f) => [f.key, f.key === 'appeal' ? '<div><p>✔ 月給24万円〜</p></div>' : `${f.label}の本文`]));

function apis({ answer = () => succeeded(OPTIONS), endedAfterChecks = 1, stripe } = {}) {
  return routeFetch({ line: fakeLine({ profiles: { Uowner: '山田', Ustaff: '佐藤' } }), claude: fakeBatches({ answer, endedAfterChecks }), stripe });
}

/** 契約・事業所・求人・原稿・代表者と担当者をつくる */
async function seed({ status = 'active', withManuscript = true } = {}) {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  await t.db.query("UPDATE organizations SET status = $2, stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_1' WHERE id = $1", [org.id, status]);
  await t.db.query("INSERT INTO line_users (line_user_id, display_name, organization_id, role) VALUES ('Uowner', '山田', $1, 'owner'), ('Ustaff', '佐藤', $1, 'staff')", [org.id]);
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', status: 'active' });
  let manuscriptId = null;
  if (withManuscript) {
    [{ id: manuscriptId }] = await t.db.query("INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, $2::jsonb) RETURNING id", [j.id, JSON.stringify(MANUSCRIPT)]);
  }
  return { org, f, j, manuscriptId };
}

const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
const pb = (userId, data) => ({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId }, postback: { data } });
const msg = (userId, text) => ({ type: 'message', replyToken: 'rt', source: { type: 'user', userId }, message: { type: 'text', text } });

async function send(event, { e = env, fetch = apis() } = {}) {
  const body = JSON.stringify({ events: [event] });
  const pending = [];
  const before = fetch.line.replies().length;
  const res = await handleWebhook(new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body }), e, {
    fetch,
    db: t.db,
    log: () => {},
    waitUntil: (p) => pending.push(p),
    sleep: async () => {},
  });
  assert.equal(res.status, 200);
  await Promise.all(pending);
  const replies = fetch.line.replies();
  return { messages: replies.length > before ? replies[replies.length - 1] : null, fetch };
}

const quickData = (m) => m.quickReply.items.map((i) => i.action.data);

test('［ジョブメドレー管理］→ 求人 → 項目 → 理由：ボタンだけで進み、改善案はバッチに出して「つくっています」と返す', async () => {
  const { j } = await seed();
  const fetch = apis({ endedAfterChecks: 99 });
  const start = await send(msg('Ustaff', 'ジョブメドレー管理'), { fetch });
  assert.equal(start.messages[0].text, `${REVISION_TEXTS.chooseJob}${REVISION_TEXTS.remaining(4)}`, '今月の残りの回数を見せる（毎月4回まで）');
  assert.deepEqual(quickData(start.messages[0]), [`m=job&j=${j.id}`]);
  assert.equal(start.messages[0].quickReply.items[0].action.label, 'すまいる清須・児童指導員（正職員）', '20文字までならそのまま');

  const fields = await send(pb('Ustaff', `m=job&j=${j.id}`), { fetch });
  assert.deepEqual(quickData(fields.messages[0]), ['title', 'appeal', 'duties', 'training', 'benefits', 'welcome'].map((f) => `m=fix&j=${j.id}&f=${f}`));
  const reasons = await send(pb('Ustaff', `m=fix&j=${j.id}&f=duties`), { fetch });
  assert.match(reasons.messages[0].text, /仕事内容ですね/);
  assert.equal(reasons.messages[0].quickReply.items.length, 4);

  const why = await send(pb('Ustaff', `m=why&j=${j.id}&f=duties&r=more`), { fetch });
  assert.equal(why.messages[0].text, `${REVISION_TEXTS.started}${REVISION_TEXTS.remaining(3)}`);
  const [req] = fetch.claude.created();
  assert.match(req.custom_id, /^rev-\d+$/);
  assert.deepEqual(req.params.output_config, { effort: 'max' });
  assert.match(req.params.messages[0].content, /「仕事内容」だけについて/);
  assert.match(req.params.messages[0].content, /【直したい理由】応募を増やしたい/);

  // 同じ項目を案づくりの最中にもう一度頼むと、二重にはつくらない
  const again = await send(pb('Uowner', `m=why&j=${j.id}&f=duties&r=season`), { fetch });
  assert.equal(again.messages[0].text, REVISION_TEXTS.busy);
  assert.equal(fetch.claude.created().length, 1);
});

test('改善案ができたら（LINEの受信のついでに確かめて）依頼した人にカルーセルで送る → 選ぶ → 確認 → 反映待ち → 運営が［反映しました］', async () => {
  const { j } = await seed();
  const fetch = apis();
  await send(pb('Ustaff', `m=why&j=${j.id}&f=title&r=more`), { fetch });
  // 依頼の返事のついでに確かめ、終わっていたので案が届く
  const pushes = fetch.line.pushes();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].to, 'Ustaff');
  assert.match(pushes[0].messages[0].text, /訴求文タイトルの改善案が3つできました/);
  const carousel = pushes[0].messages[1].contents.contents;
  assert.equal(carousel.length, 3);
  assert.equal(carousel[0].body.contents[0].text, '未経験から療育のプロへ。先輩とペアで始められます');
  const [{ id: revId }] = await t.db.query('SELECT id FROM revision_requests');
  assert.equal(carousel[1].footer.contents[0].action.data, `m=pick&r=${revId}&i=1`);

  const pick = await send(pb('Uowner', `m=pick&r=${revId}&i=1`), { fetch });
  assert.match(pick.messages[0].template.text, /^案2で「すまいる清須・児童指導員（正職員）」の訴求文タイトルを反映します/);
  assert.deepEqual(pick.messages[0].template.actions.map((a) => a.data), [`m=apply&r=${revId}&i=1`, `m=cancel&r=${revId}`]);

  const apply = await send(pb('Uowner', `m=apply&r=${revId}&i=1`), { fetch });
  assert.equal(apply.messages[0].text, REVISION_TEXTS.accepted);
  const notice = fetch.line.pushes().find((p) => p.to === 'Uadmin');
  assert.match(notice.messages[0].text, /^【反映のお願い】依頼#\d+\n社会福祉法人テスト会／すまいる清須・児童指導員（正職員）\n項目：訴求文タイトル/);
  assert.equal(notice.messages[1].text, '子どもの「できた」を一緒に喜べる仕事です');
  assert.equal(notice.messages[2].template.actions[0].data, `m=applied&r=${revId}`);

  // 2回目の［反映する］（ほかの担当者でも）は受け付け済み
  const twice = await send(pb('Ustaff', `m=apply&r=${revId}&i=0`), { fetch });
  assert.equal(twice.messages[0].text, REVISION_TEXTS.alreadyAccepted);

  // 会員は［反映しました］を押せない
  assert.equal((await send(pb('Uowner', `m=applied&r=${revId}`), { fetch })).messages, null);
  assert.equal((await t.db.query('SELECT status FROM revision_requests'))[0].status, 'queued');

  const applied = await send(pb('Uadmin', `m=applied&r=${revId}`), { fetch });
  assert.equal(applied.messages[0].text, REVISION_TEXTS.adminApplied(revId));
  const done = fetch.line.pushes().filter((p) => p.messages[0].text === REVISION_TEXTS.applied('すまいる清須・児童指導員（正職員）', '訴求文タイトル'));
  assert.deepEqual(done.map((p) => p.to).sort(), ['Uowner', 'Ustaff']);
  const [latest] = await t.db.query('SELECT fields, model FROM manuscripts ORDER BY id DESC LIMIT 1');
  assert.equal(latest.fields.title, '子どもの「できた」を一緒に喜べる仕事です');
  assert.equal(latest.fields.duties, '仕事内容の本文', 'ほかの項目はそのまま');
  assert.equal(latest.model, `改善案#${revId}`);
  assert.equal((await send(pb('Uadmin', `m=applied&r=${revId}`), { fetch })).messages[0].text, REVISION_TEXTS.adminAlready(revId));
});

test('改善案：決まりに合わない案（作った声・同じタイトル）は落とし、全部だめなら失敗を知らせる。［やめる］もできる', async () => {
  assert.deepEqual(keepValidOptions(['<div>M.Tさんの声</div>', '<div><p>✔ 月給</p></div>', 'ただの文'], MANUSCRIPT, 'appeal', { staffVoices: [] }), ['<div><p>✔ 月給</p></div>']);
  assert.deepEqual(keepValidOptions(['同じ', '別'], MANUSCRIPT, 'title', { otherTitles: ['同じ'] }), ['別']);

  const { j } = await seed();
  const bad = apis({ answer: () => succeeded('【案1】\nM.Tさん（30代）の声\n\n【案2】\nスタッフの声：楽しいです') });
  await send(pb('Ustaff', `m=why&j=${j.id}&f=appeal&r=readable`), { fetch: bad });
  assert.equal(bad.line.pushes()[0].messages[0].text, REVISION_TEXTS.failed);
  const notice = bad.line.pushes().find((p) => p.to === 'Uadmin');
  assert.match(notice.messages[0].text, /^【お知らせ】改善案をつくれませんでした（依頼#\d+・社会福祉法人テスト会）\n理由：決まりに合う案ができませんでした/);
  assert.equal((await t.db.query('SELECT status FROM revision_requests'))[0].status, 'failed');

  const fetch = apis();
  await send(pb('Ustaff', `m=why&j=${j.id}&f=duties&r=season`), { fetch });
  const [{ id }] = await t.db.query("SELECT id FROM revision_requests WHERE status = 'proposed'");
  assert.equal((await send(pb('Ustaff', `m=cancel&r=${id}`), { fetch })).messages[0].text, REVISION_TEXTS.canceled);
  assert.equal((await send(pb('Ustaff', `m=apply&r=${id}&i=0`), { fetch })).messages[0].text, REVISION_TEXTS.expired);
});

test('改善案：最大品質で切れたら、1段下げて1回だけつくり直して届ける', async () => {
  const { j } = await seed();
  const fetch = apis({ answer: (params) => (params.output_config.effort === 'max' ? { type: 'succeeded', message: { stop_reason: 'max_tokens', content: [] } } : succeeded(OPTIONS)) });
  await send(pb('Ustaff', `m=why&j=${j.id}&f=duties&r=more`), { fetch });
  assert.deepEqual(fetch.claude.created().map((r) => r.params.output_config.effort), ['max', 'xhigh']);
  assert.equal(fetch.line.pushes().length, 0);
  await send(msg('Ustaff', 'メニュー'), { fetch });
  assert.match(fetch.line.pushes()[0].messages[0].text, /仕事内容の改善案が3つできました/);
});

test('［ジョブメドレー管理］：原稿がない・ほかの契約の求人・停止中の契約・1日と1か月の上限は断る', async () => {
  const { j } = await seed({ withManuscript: false });
  assert.equal((await send(msg('Uowner', 'ジョブメドレー管理'))).messages[0].text, REVISION_TEXTS.noJobs);

  // ほかの契約の会員からは見えない
  const other = await createOrganization(t.db, '別の法人');
  await t.db.query("INSERT INTO line_users (line_user_id, organization_id, role) VALUES ('Uother', $1, 'owner')", [other.id]);
  await t.db.query("INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, '{}'::jsonb)", [j.id]);
  assert.equal((await send(pb('Uother', `m=job&j=${j.id}`))).messages[0].text, REVISION_TEXTS.notFound);
  assert.equal((await send(pb('Uother', `m=why&j=${j.id}&f=title&r=more`))).messages[0].text, REVISION_TEXTS.notFound);

  const limited = { ...env, REVISION_DAILY_LIMIT: '1' };
  const fetch = apis({ endedAfterChecks: 99 });
  assert.equal((await send(pb('Uowner', `m=why&j=${j.id}&f=title&r=more`), { e: limited, fetch })).messages[0].text, `${REVISION_TEXTS.started}${REVISION_TEXTS.remaining(3)}`);
  assert.equal((await send(pb('Uowner', `m=why&j=${j.id}&f=duties&r=more`), { e: limited, fetch })).messages[0].text, REVISION_TEXTS.limit(1));
  const monthly = { ...env, REVISION_DAILY_LIMIT: '9', REVISION_MONTHLY_LIMIT: '1' };
  assert.equal((await send(pb('Uowner', `m=why&j=${j.id}&f=duties&r=more`), { e: monthly, fetch })).messages[0].text, REVISION_TEXTS.monthlyLimit(1));
  assert.equal((await send(msg('Uowner', 'ジョブメドレー管理'), { e: monthly })).messages[0].text, REVISION_TEXTS.monthlyLimit(1), '回数を使い切ったら、はじめから断る');

  await t.db.query("UPDATE organizations SET status = 'paused'");
  assert.equal((await send(msg('Uowner', 'ジョブメドレー管理'))).messages[0].text, REVISION_TEXTS.paused);
});

/** Stripeのにせもの（ポータルの設定とセッション） */
function fakeStripe() {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, body: new URLSearchParams(init.body ?? '') });
    const json = (b) => new Response(JSON.stringify(b));
    if (u.pathname === '/v1/billing_portal/configurations') return json({ id: 'bpc_1' });
    if (u.pathname === '/v1/billing_portal/sessions') return json({ id: 'bps_1', url: 'https://billing.stripe.com/p/session/test_1' });
    return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

test('カードの変更：代表者だけがリンクを受け取り、開くと支払い方法だけ変えられるポータルへ移る（設定は1回だけつくる）', async () => {
  await seed();
  const stripe = fakeStripe();
  const fetch = apis({ stripe });
  assert.equal((await send(pb('Ustaff', 'm=card'), { fetch })).messages[0].text, CARD_TEXTS.ownerOnly);
  const res = await send(pb('Uowner', 'm=card'), { fetch });
  const uri = res.messages[0].template.actions[0].uri;
  assert.match(uri, /^https:\/\/medihomini-line\.vercel\.app\/api\/card\?t=[\w-]{22}$/);

  const open = (u) => handleCard(new Request(u), env, { db: t.db, fetch: stripe, log: () => {} });
  const r1 = await open(uri);
  assert.equal(r1.status, 303);
  assert.equal(r1.headers.get('location'), 'https://billing.stripe.com/p/session/test_1');
  const config = stripe.calls.find((c) => c.path === '/v1/billing_portal/configurations').body;
  assert.equal(config.get('features[payment_method_update][enabled]'), 'true');
  assert.equal(config.get('features[subscription_cancel][enabled]'), 'false');
  assert.equal(config.get('business_profile[terms_of_service_url]'), `${BASE}/terms`);
  const session = stripe.calls.find((c) => c.path === '/v1/billing_portal/sessions').body;
  assert.equal(session.get('customer'), 'cus_1');
  assert.equal(session.get('configuration'), 'bpc_1');

  await open(uri);
  assert.equal(stripe.calls.filter((c) => c.path === '/v1/billing_portal/configurations').length, 1, '設定は覚えておいて使い回す');

  assert.equal((await open(`${BASE}/api/card?t=nope`)).status, 410);
  await t.db.query("UPDATE card_links SET expires_at = now() - interval '1 minute'");
  assert.equal((await open(uri)).status, 410);
});

const stripeEvent = async (type, object, { fetch } = {}) => {
  const body = JSON.stringify({ type, data: { object } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', env.STRIPE_WEBHOOK_SECRET).update(`${ts}.${body}`).digest('hex');
  const res = await handleStripeWebhook(new Request(`${BASE}/api/stripe/webhook`, { method: 'POST', headers: { 'stripe-signature': `t=${ts},v1=${sig}` }, body }), env, { db: t.db, fetch, log: () => {} });
  return res.status;
};

test('支払いが止まったら停止中にして代表者にカードの変更ボタンを送る（再試行のたびには送らない）。戻ったら再開を知らせる', async () => {
  await seed();
  const fetch = apis();
  assert.equal(await stripeEvent('invoice.payment_failed', { customer: 'cus_1' }, { fetch }), 200);
  assert.equal((await t.db.query('SELECT status FROM organizations'))[0].status, 'paused');
  let pushes = fetch.line.pushes();
  assert.deepEqual(pushes.map((p) => p.to), ['Uowner']);
  assert.equal(pushes[0].messages[0].template.text, CARD_TEXTS.paymentFailed);
  assert.match(pushes[0].messages[0].template.actions[0].uri, /\/api\/card\?t=/);

  await stripeEvent('invoice.payment_failed', { customer: 'cus_1' }, { fetch });
  assert.equal(fetch.line.pushes().length, 1);

  await stripeEvent('invoice.paid', { customer: 'cus_1' }, { fetch });
  pushes = fetch.line.pushes();
  assert.equal(pushes[1].messages[0].text, CARD_TEXTS.resumed);
  assert.equal((await t.db.query('SELECT status FROM organizations'))[0].status, 'active');
});

test('定期実行：終わったバッチを受け取って知らせる。CRON_SECRET があれば合言葉のない呼び出しは断る', async () => {
  const { j } = await seed();
  const fetch = apis({ endedAfterChecks: 2 });
  await send(pb('Ustaff', `m=why&j=${j.id}&f=welcome&r=differ`), { fetch });
  assert.equal(fetch.line.pushes().length, 0, '1回目の確認ではまだ');
  await t.db.query("UPDATE revision_requests SET checked_at = now() - interval '1 minute'");
  const cron = (headers = {}, e = env) => handleBrainCron(new Request(`${BASE}/api/cron/brain`, { headers }), e, { db: t.db, fetch, log: () => {} });
  assert.equal((await cron({}, { ...env, CRON_SECRET: 's3cret' })).status, 401);
  const res = await cron({ authorization: 'Bearer s3cret' }, { ...env, CRON_SECRET: 's3cret' });
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.checked, 1);
  assert.equal(body.finished, 1);
  assert.equal(body.weekly.sent, 0, '数字がないので週次レポートは送らない');
  assert.equal(body.monthly.started, 0, '今月はじめた契約には、毎月の配信をつくらない');
  assert.match(fetch.line.pushes()[0].messages[0].text, /歓迎要件の改善案が3つできました/);
});
