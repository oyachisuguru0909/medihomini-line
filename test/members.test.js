// 会員まわり（友だち追加・招待・登録・代表者と担当者・管理者のコマンド）を、入口から通しで確かめる。
// データベースはPGlite、LINEのAPIはにせもの（IDトークンは「id-ユーザーID」）。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook } from '../lib/webhook.js';
import { handleRegister, REGISTER_TEXTS, registeredText, resetBotCache } from '../lib/register.js';
import { TEXTS, ADMIN_HELP, inviteMessages } from '../lib/handler.js';
import { CONTRACTED_TEXT } from '../lib/replies.js';
import { createTestDb, fakeLine } from './helpers.js';
import { ensureMemberRichMenu, resetMemberRichMenuCache } from '../lib/richmenu.js';

const SECRET = 'test-secret';
const LIFF_ID = '1657000000-AbCdEfGh';
const BASE = 'https://medihomini-line.vercel.app';
const baseEnv = {
  LINE_CHANNEL_SECRET: SECRET,
  LINE_CHANNEL_ACCESS_TOKEN: 'test-token',
  ADMIN_LINE_USER_IDS: 'Uadmin',
  LIFF_ID,
};
const profiles = { Uowner: '山田 太郎', Ustaff: '佐藤 花子', Uother: '鈴木' };

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  await t.reset();
  resetBotCache();
  resetMemberRichMenuCache();
});

const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
const user = (userId) => ({ type: 'user', userId });
const msg = (userId, text) => ({ type: 'message', replyToken: 'rt', source: user(userId), message: { type: 'text', text } });
const pb = (userId, data) => ({ type: 'postback', replyToken: 'rt', source: user(userId), postback: { data } });
const texts = (messages) => messages.map((m) => m.text ?? m.template?.text);

/** LINEのトークで送ったことにする */
async function send(event, { env = {}, line = fakeLine({ profiles }), db = t.db } = {}) {
  const body = JSON.stringify({ destination: 'Ubot', events: [event] });
  const request = new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body });
  const logs = [];
  const res = await handleWebhook(request, { ...baseEnv, ...env }, { fetch: line, db, log: (e) => logs.push(e) });
  assert.equal(res.status, 200);
  const [messages = null] = line.replies();
  return { messages, line, logs };
}

/** 登録ページで［登録する］を押したことにする（preview: true は、押す前の確認） */
async function register(token, userId, { preview = false, env = {}, line = fakeLine({ profiles }), idToken } = {}) {
  const request = new Request(`${BASE}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ t: token, idToken: idToken ?? `id-${userId}`, ...(preview ? { preview: true } : {}) }),
  });
  const res = await handleRegister(request, { ...baseEnv, ...env }, { fetch: line, db: t.db, log: () => {} });
  return { status: res.status, body: await res.json(), line };
}

const tokenIn = (messages) =>
  messages.map((m) => m.text ?? '').join('\n').match(/liff\.line\.me\/1657000000-AbCdEfGh\?t=([A-Za-z0-9_-]+)/)?.[1];

/** 管理者が契約を登録し、代表者が招待リンクから登録するところまで */
async function contractWithOwner(name = 'テスト福祉会') {
  const { messages } = await send(msg('Uadmin', `契約登録 ${name}`));
  const token = tokenIn(messages);
  await register(token, 'Uowner');
  return token;
}

async function staffInviteToken() {
  const { messages } = await send(pb('Uowner', 'm=invite'));
  return tokenIn(messages);
}

test('友だち追加とブロックを記録する（あいさつは管理画面が送るので、返事はしない）', async () => {
  const { messages } = await send({ type: 'follow', replyToken: 'rt', source: user('Uother') });
  assert.equal(messages, null);
  let [row] = await t.db.query('SELECT * FROM line_users');
  assert.equal(row.display_name, '鈴木');
  await send({ type: 'unfollow', source: user('Uother') });
  [row] = await t.db.query('SELECT * FROM line_users');
  assert.ok(row.unfollowed_at instanceof Date);
});

test('管理者は「管理」で使い方を見られる。管理者以外には何も返さない', async () => {
  assert.deepEqual(texts((await send(msg('Uadmin', '管理'))).messages), [ADMIN_HELP]);
  assert.equal((await send(msg('Uother', '管理'))).messages, null);
  assert.equal((await send(msg('Uother', '契約登録 あやしい法人'))).messages, null);
  assert.deepEqual(await t.db.query('SELECT * FROM organizations'), []);
});

test('管理者の「契約登録」で契約と代表者用の招待ができ、［LINEで送る］と転送用の文が返る', async () => {
  const { messages } = await send(msg('Uadmin', '契約登録　社会福祉法人テスト福祉会'));
  assert.equal(messages[0].text, '契約#1「社会福祉法人テスト福祉会」を登録しました。');
  const share = messages[1].template.actions[0];
  assert.equal(share.label, 'LINEで送る');
  assert.ok(share.uri.startsWith('https://line.me/R/share?text='));
  assert.ok(share.uri.length <= 1000);
  assert.match(messages[2].text, /代表者登録のご案内/);
  assert.doesNotMatch(messages[2].text, /コード/, '会員にコードは見せない');
  assert.ok(tokenIn(messages));
  const [invite] = await t.db.query('SELECT role, created_by FROM invites');
  assert.deepEqual(invite, { role: 'owner', created_by: 'Uadmin' });
});

test('「契約登録」だけだと法人名を聞き返す。登録ページの設定（LIFF_ID）がまだなら招待は出さない', async () => {
  assert.match((await send(msg('Uadmin', '契約登録'))).messages[0].text, /法人名/);
  const { messages } = await send(msg('Uadmin', '契約登録 A'), { env: { LIFF_ID: '' } });
  assert.deepEqual(texts(messages), ['契約#1「A」を登録しました。', TEXTS.inviteNotReady]);
});

test('登録ページ：押す前に「〇〇の代表者として登録します」を出し、［登録する］で登録する', async () => {
  const { messages } = await send(msg('Uadmin', '契約登録 テスト福祉会'));
  const token = tokenIn(messages);

  const preview = await register(token, 'Uowner', { preview: true });
  assert.deepEqual(preview.body, { ok: true, organizationName: 'テスト福祉会', role: '代表者' });
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM line_users'))[0].n, 0, '確認だけでは登録しない');

  const line = fakeLine({ profiles });
  const done = await register(token, 'Uowner', { env: { MEMBER_RICHMENU_ID: 'richmenu-member' }, line });
  assert.equal(done.status, 200);
  assert.equal(done.body.ok, true);
  assert.equal(done.body.chatUrl, 'https://line.me/R/ti/p/%40123abcde');
  assert.ok(line.calls.some((c) => c.method === 'POST' && c.path === '/v2/bot/user/Uowner/richmenu/richmenu-member'));
  assert.deepEqual(line.pushes(), [{ to: 'Uowner', messages: [{ type: 'text', text: registeredText('テスト福祉会', 'owner') }] }]);
  const [row] = await t.db.query(`SELECT display_name, role FROM line_users WHERE line_user_id = 'Uowner'`);
  assert.deepEqual(row, { display_name: '山田 太郎', role: 'owner' });
});

test('登録ページ：LINEのログインが確かめられなければ断る', async () => {
  const token = await contractWithOwner();
  const res = await register(token, 'Uother', { idToken: 'forged' });
  assert.equal(res.status, 401);
  assert.equal(res.body.message, REGISTER_TEXTS.loginFailed);
});

test('登録ページ：見つからない・使用済み・期限切れのリンクは、それぞれ案内する', async () => {
  assert.equal((await register('A'.repeat(22), 'Uother')).body.message, REGISTER_TEXTS.notFound);
  assert.equal((await register('bad token!', 'Uother')).status, 400);

  const token = await contractWithOwner();
  assert.equal((await register(token, 'Uother')).body.message, REGISTER_TEXTS.used);

  const staffToken = await staffInviteToken();
  await t.db.query(`UPDATE invites SET expires_at = now() - interval '1 minute' WHERE code = $1`, [staffToken]);
  assert.equal((await register(staffToken, 'Uother', { preview: true })).body.message, REGISTER_TEXTS.expired);
});

test('登録ページ：登録済みの人がもう一度開いても二重に登録せず、別の契約の招待は断る', async () => {
  const token = await contractWithOwner('A');
  const again = await register(token, 'Uowner');
  assert.equal(again.body.already, true);
  assert.equal(again.line.pushes().length, 0);

  const { messages } = await send(msg('Uadmin', '契約登録 B'));
  const other = await register(tokenIn(messages), 'Uowner');
  assert.equal(other.body.message, REGISTER_TEXTS.otherContract);
  const unused = await t.db.query('SELECT count(*)::int AS n FROM invites WHERE used_at IS NULL');
  assert.equal(unused[0].n, 1, '使えなかった招待は残る');
});

test('代表者は担当者を招待でき、担当者は招待できない。一覧には両方が出る', async () => {
  await contractWithOwner('A');
  const { messages } = await send(msg('Uowner', '担当者を招待'));
  assert.match(messages[0].template.text, /担当者の招待をつくりました/);
  assert.match(messages[1].text, /「A」の担当者として登録できます/);
  const token = tokenIn(messages);
  const [invite] = await t.db.query('SELECT role FROM invites WHERE code = $1', [token]);
  assert.equal(invite.role, 'staff');

  assert.equal((await register(token, 'Ustaff')).body.role, '担当者');
  assert.deepEqual(texts((await send(pb('Ustaff', 'm=invite'))).messages), [TEXTS.ownerOnly]);

  const list = await send(pb('Ustaff', 'm=members'));
  assert.equal(list.messages[0].text, '「A」の登録者\n代表者：山田 太郎\n担当者：佐藤 花子');
});

test('［契約・担当者］は、代表者には招待・一覧・カードの変更、担当者には一覧だけを出す', async () => {
  await contractWithOwner('A');
  const owner = await send(pb('Uowner', 'm=contract'));
  assert.deepEqual(owner.messages[0].template.actions.map((a) => a.data), ['m=invite', 'm=members', 'm=card']);
  await register(await staffInviteToken(), 'Ustaff');
  const staff = await send(msg('Ustaff', '契約・担当者'));
  assert.deepEqual(staff.messages[0].template.actions.map((a) => a.data), ['m=members']);
});

test('「メニュー」は、会員には会員用、それ以外には契約前のメニューを出す', async () => {
  await contractWithOwner('A');
  const member = await send(msg('Uowner', 'メニュー'));
  assert.deepEqual(member.messages[0].template.actions.map((a) => a.data), ['m=jobmedley', 'm=consult', 'm=mypage', 'm=contract']);
  const prospect = await send(msg('Uother', 'メニュー'));
  assert.equal(prospect.messages[0].template.actions[0].type, 'message');
});

test('会員でない人がボタン（postback）を押したら、登録の案内をする', async () => {
  assert.deepEqual(texts((await send(pb('Uother', 'm=contract'))).messages), [TEXTS.notMember]);
});

test('リリース後の［ご契約済みの方］は、会員には登録済み、それ以外には登録のしかたを返す', async () => {
  await contractWithOwner('A');
  const env = { RELEASED: 'true' };
  assert.deepEqual(texts((await send(msg('Uowner', 'ご契約済みの方'), { env })).messages), [
    'すでに「A」の代表者として登録されています。',
  ]);
  assert.deepEqual(texts((await send(msg('Uother', 'ご契約済みの方'), { env })).messages), [CONTRACTED_TEXT]);
});

test('管理者の「契約一覧」と「代表者招待」', async () => {
  await contractWithOwner('A');
  await send(msg('Uadmin', '契約登録 B'));
  const list = await send(msg('Uadmin', '契約一覧'));
  assert.equal(list.messages[0].text, '【契約一覧】新しい順\n#2 B（利用中）代表者0・担当者0\n#1 A（利用中）代表者1・担当者0');
  const again = await send(msg('Uadmin', '代表者招待 #2'));
  assert.match(again.messages[1].text, /「B」の代表者として登録できます/);
  const missing = await send(msg('Uadmin', '代表者招待 99'));
  assert.match(missing.messages[0].text, /見つかりませんでした/);
});

test('データベースに届かないとき：ボタンにはやり直しのお願い、ふつうの質問には何も返さない', async () => {
  const broken = {
    query: async () => {
      throw new Error('db down');
    },
    transaction: async () => {
      throw new Error('db down');
    },
  };
  const button = await send(pb('Uother', 'm=contract'), { db: broken });
  assert.deepEqual(texts(button.messages), [TEXTS.error]);
  const free = await send(msg('Uother', '求人のことで相談です'), { db: broken });
  assert.equal(free.messages, null);
  assert.ok(free.logs.length >= 1);
});

test('法人名が長くて［LINEで送る］のリンクがLINEの上限を超えるときは、文だけで返す', () => {
  const messages = inviteMessages({
    invite: { code: 'A'.repeat(22), role: 'owner', expires_at: new Date() },
    organizationName: 'と'.repeat(100),
    liffId: LIFF_ID,
    intro: '招待です。',
  });
  assert.equal(messages[0].type, 'text');
  assert.match(messages[1].text, /liff\.line\.me/);
});

test('登録すると、データベースに残っている会員用メニューに切り替わる（環境変数なしで）', async () => {
  await ensureMemberRichMenu(t.db, { accessToken: 'token', image: Buffer.from('png'), fetchImpl: fakeLine() });
  const { messages } = await send(msg('Uadmin', '契約登録 A'));
  const line = fakeLine({ profiles });
  await register(tokenIn(messages), 'Uowner', { line });
  assert.ok(line.calls.some((c) => c.method === 'POST' && c.path === '/v2/bot/user/Uowner/richmenu/richmenu-1'));
});
