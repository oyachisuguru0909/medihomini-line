// 会員の［相談する］（24時間の相談への自動の答え。Sonnet）を、LINEの入口から通しで確かめる。
// データベースはPGlite、LINE・Claude（ふつうのMessages API）はにせもの。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook } from '../lib/webhook.js';
import { CONSULT_TEXTS, looksLikeSecret, splitAnswer } from '../lib/consult.js';
import { monthSpendYen } from '../lib/usage.js';
import { createOrganization } from '../lib/store.js';
import { saveFacility, saveJobPosting } from '../lib/karte.js';
import { lastCompleteWeek, addDays } from '../lib/weeks.js';
import { createTestDb, fakeLine, routeFetch } from './helpers.js';

const SECRET = 'line-secret';
const BASE = 'https://medihomini-line.vercel.app';
const env = { LINE_CHANNEL_SECRET: SECRET, LINE_CHANNEL_ACCESS_TOKEN: 'line-token', ADMIN_LINE_USER_IDS: 'Uadmin', ANTHROPIC_API_KEY: 'sk-ant-test' };

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

async function seed() {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  await t.db.query("INSERT INTO line_users (line_user_id, display_name, organization_id, role) VALUES ('Uowner', '山田', $1, 'owner'), ('Ustaff', '佐藤', $1, 'staff')", [org.id]);
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', status: 'active' });
  const week = lastCompleteWeek();
  await t.db.query("INSERT INTO job_metrics (job_posting_id, media, week_start, views, applications) VALUES ($1, 'jobmedley', $2::date, 30, 0), ($1, 'jobmedley', $3::date, 28, 0)", [j.id, week, addDays(week, -7)]);
  return { org, j };
}

/** Claude（ふつうのMessages API）のにせもの。answer(body) が本文を返す。status を返すと失敗にする */
function fakeMessages(answer) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const a = answer(body, calls.length);
    if (typeof a === 'number') return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'bad' } }), { status: a });
    return new Response(JSON.stringify({ model: body.model, stop_reason: 'end_turn', usage: { input_tokens: 2000, output_tokens: 1000 }, content: [{ type: 'text', text: a }] }));
  };
  fn.calls = calls;
  return fn;
}

function apis(answer = () => '応募が2週続けて0件なので、まずタイトルの見直しをおすすめします。', { failReply = false } = {}) {
  const line = fakeLine({ profiles: { Uowner: '山田', Ustaff: '佐藤' } });
  const flaky = async (url, init) =>
    failReply && new URL(url).pathname === '/v2/bot/message/reply' ? new Response('{"message":"Invalid reply token"}', { status: 400 }) : line(url, init);
  Object.assign(flaky, { calls: line.calls, replies: line.replies, pushes: line.pushes });
  return routeFetch({ line: flaky, claude: fakeMessages(answer) });
}

const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
const pb = (userId, data) => ({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId }, postback: { data } });
const msg = (userId, text) => ({ type: 'message', replyToken: 'rt', source: { type: 'user', userId }, message: { type: 'text', text } });

async function send(event, fetch, e = env) {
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
  return replies.length > before ? replies[replies.length - 1] : null;
}

const quickData = (m) => m.quickReply.items.map((i) => i.action.data);

test('［相談する］→ 話題のボタン：契約・求人・週ごとの数字をふまえて答える（入力中のアニメーションを出し、返信で届く）。続けて文で聞くと、前の流れも渡す', async () => {
  const { org } = await seed();
  const fetch = apis((body, n) => (n === 1 ? '応募が2週続けて0件なので、まずタイトルの見直しをおすすめします。' : '同じエリアの相場は、求人の条件と合わせて見るのがおすすめです。'));
  const start = await send(pb('Ustaff', 'm=consult'), fetch);
  assert.equal(start[0].text, CONSULT_TEXTS.start);
  assert.deepEqual(quickData(start[0]), ['apply', 'interview', 'retention', 'system', 'other'].map((k) => `m=ask&t=${k}`));

  const answer = await send(pb('Ustaff', 'm=ask&t=apply'), fetch);
  assert.equal(answer[0].text, '応募が2週続けて0件なので、まずタイトルの見直しをおすすめします。');
  const [req] = fetch.claude.calls;
  assert.equal(req.model, 'claude-sonnet-5-5');
  assert.deepEqual(req.output_config, { effort: 'medium' });
  assert.ok(req.system[0].cache_control, '毎回同じ部分はキャッシュする');
  assert.match(req.system[0].text, /1か月に4回まで/);
  const info = req.system[1].text;
  assert.match(info, /相談している人：佐藤さん（担当者）/);
  assert.match(info, /契約：社会福祉法人テスト会／毎月払い／ご契約日 \d{4}-\d{2}-\d{2}／最低契約期間の満了日 \d{4}-\d{2}-\d{2}/);
  assert.match(info, /今月の見直しの残り：あと4回（毎月4回まで）/);
  assert.match(info, /・すまいる清須・児童指導員（正職員）（掲載中）\n　.+：閲覧 28・応募 0\n　.+：閲覧 30・応募 0\n　判定：効果不良（応募が2週続けて0件です）/);
  assert.deepEqual(req.messages, [{ role: 'user', content: '［相談する］で「応募が来ない」を選びました。' }]);
  const loading = fetch.line.calls.find((c) => c.path === '/v2/bot/chat/loading/start');
  assert.deepEqual(loading.body, { chatId: 'Ustaff', loadingSeconds: 30 });

  const next = await send(msg('Ustaff', 'パートさんの時給はいくらが相場ですか'), fetch);
  assert.equal(next[0].text, '同じエリアの相場は、求人の条件と合わせて見るのがおすすめです。');
  assert.deepEqual(fetch.claude.calls[1].messages.map((m) => m.role), ['user', 'assistant', 'user'], '前の流れも渡す');
  assert.equal(fetch.claude.calls[1].messages[2].content, 'パートさんの時給はいくらが相場ですか');
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM consult_messages'))[0].n, 4);
  assert.equal(await monthSpendYen(t.db, org.id), 4, '相談の答えも使用額に入る（1回 約2円）');

  // ほかのメニューに移ったら受付を終える。受付の外の文には自動で答えない（担当が手で返す）
  await send(pb('Ustaff', 'm=mypage'), fetch);
  assert.equal(await send(msg('Ustaff', 'ありがとうございました'), fetch), null);
  assert.equal(fetch.claude.calls.length, 2);
  // ［ジョブメドレー管理］に移っても受付を終え、文は依頼の下書きになる
  await send(pb('Ustaff', 'm=consult'), fetch);
  await send(msg('Ustaff', 'タイトル'), fetch);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM consult_sessions'))[0].n, 1);
  await send(pb('Ustaff', 'm=jobmedley'), fetch);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM consult_sessions'))[0].n, 0);
});

test('担当に回すこと：答えの最後の【担当へ】は会員に見せず、運営に知らせて受付を終える（以後の文には自動で答えない）', async () => {
  assert.deepEqual(splitAnswer('承知しました。\n【担当へ】求人を止める\n余計な行'), { answer: '承知しました。', staff: '求人を止める' });
  assert.deepEqual(splitAnswer('ふつうの答え'), { answer: 'ふつうの答え', staff: null });

  await seed();
  const fetch = apis(() => '時給を上げられたのですね。原稿の給与の欄に反映します。\n【担当へ】児童指導員の時給を1,300円に変更（カルテと原稿）');
  await send(pb('Ustaff', 'm=consult'), fetch);
  const reply = await send(msg('Ustaff', '時給を1,300円に上げました'), fetch);
  assert.equal(reply[0].text, `時給を上げられたのですね。原稿の給与の欄に反映します。\n\n${CONSULT_TEXTS.escalated}`, '「担当に確認」がなければ足す');
  const notice = fetch.line.pushes().find((p) => p.to === 'Uadmin');
  assert.match(notice.messages[0].text, /^【相談から担当へ】社会福祉法人テスト会（契約#\d+）\n佐藤さん（担当者）\n担当がすること：児童指導員の時給を1,300円に変更（カルテと原稿）\n\n会員の相談：\n時給を1,300円に上げました\n/);
  assert.doesNotMatch(reply[0].text, /【担当へ】/);
  assert.equal((await t.db.query("SELECT escalated FROM consult_messages WHERE role = 'assistant'"))[0].escalated, true);
  assert.equal(await send(msg('Ustaff', 'よろしくお願いします'), fetch), null, '担当が引き継いだあとは、自動で答えない');
  assert.equal(fetch.claude.calls.length, 1);
});

test('IDやパスワードらしき文は、頭脳に渡さず保存もしない（受付の外でも）。1日の上限で担当へ。答えられなかったとき・返信の期限が切れたとき', async () => {
  assert.equal(looksLikeSecret('パスワードは Abc12345 です'), true);
  assert.equal(looksLikeSecret('PW: 1234'), true);
  assert.equal(looksLikeSecret('ID: taro@example.com / password: Taro2026!'), true);
  assert.equal(looksLikeSecret('パスワードを忘れました'), false);
  assert.equal(looksLikeSecret('ログインIDとパスワードを送ります'), false);

  const { org } = await seed();
  const fetch = apis();
  await send(pb('Ustaff', 'm=consult'), fetch);
  assert.equal((await send(msg('Ustaff', 'パスワードは Abc12345 です'), fetch))[0].text, CONSULT_TEXTS.secret);
  assert.equal((await send(msg('Uowner', 'ジョブメドレーのPW: hoge1234'), fetch))[0].text, CONSULT_TEXTS.secret, '受付の外でも');
  assert.equal(fetch.claude.calls.length, 0);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM consult_messages'))[0].n, 0, '保存しない');

  // 1日の上限（ここでは1回）：超えたら担当へ。運営への知らせは1日1回
  const one = { ...env, CONSULT_DAILY_LIMIT: '1' };
  await send(msg('Ustaff', '面接に来ない人が多いです'), fetch, one);
  assert.equal((await send(msg('Ustaff', 'ほかにもあります'), fetch, one))[0].text, CONSULT_TEXTS.limit);
  assert.equal(await send(msg('Ustaff', 'まだあります'), fetch, one), null, '上限で受付を終えたあとは、自動で答えない');
  await send(pb('Uowner', 'm=consult'), fetch, one);
  assert.equal((await send(msg('Uowner', '定着の相談です'), fetch, one))[0].text, CONSULT_TEXTS.limit, '同じ契約のほかの人も');
  const limits = fetch.line.pushes().filter((p) => p.to === 'Uadmin' && /上限（1回）に届きました/.test(p.messages[0].text));
  assert.equal(limits.length, 1);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM consult_messages'))[0].n, 2);

  // 頭脳が答えられなかった
  const broken = apis(() => 400);
  await send(pb('Ustaff', 'm=consult'), broken);
  assert.equal((await send(msg('Ustaff', '助成金のことです'), broken))[0].text, CONSULT_TEXTS.failed);

  // 返信の期限が切れていたら、プッシュで送る
  const late = apis(() => 'お答えします。', { failReply: true });
  await send(pb('Ustaff', 'm=consult'), late);
  await send(msg('Ustaff', '研修のつくり方を教えてください'), late);
  assert.deepEqual(late.line.pushes().at(-1), { to: 'Ustaff', messages: [{ type: 'text', text: 'お答えします。' }] });
  assert.ok(org.id);
});
