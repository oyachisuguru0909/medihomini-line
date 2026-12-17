// 会員まわり（友だち追加・招待コード・代表者と担当者・管理者のコマンド）を、
// Webhookの入口から通しで確かめる。データベースはPGlite、LINEのAPIはにせもの。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook } from '../lib/webhook.js';
import { TEXTS, ADMIN_HELP, inviteMessages } from '../lib/handler.js';
import { CONTRACTED_TEXT } from '../lib/replies.js';
import { createTestDb, fakeLine } from './helpers.js';

const SECRET = 'test-secret';
const BASE = 'https://medihomini-line.vercel.app';
const baseEnv = { LINE_CHANNEL_SECRET: SECRET, LINE_CHANNEL_ACCESS_TOKEN: 'test-token', ADMIN_LINE_USER_IDS: 'Uadmin' };
const profiles = { Uowner: '山田 太郎', Ustaff: '佐藤 花子', Uother: '鈴木' };

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  await t.reset();
});

const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
const user = (userId) => ({ type: 'user', userId });
const msg = (userId, text) => ({ type: 'message', replyToken: 'rt', source: user(userId), message: { type: 'text', text } });
const pb = (userId, data) => ({ type: 'postback', replyToken: 'rt', source: user(userId), postback: { data } });

async function send(event, { env = {}, line = fakeLine({ profiles }), db = t.db } = {}) {
  const body = JSON.stringify({ destination: 'Ubot', events: [event] });
  const request = new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body });
  const logs = [];
  const res = await handleWebhook(request, { ...baseEnv, ...env }, { fetch: line, db, log: (e) => logs.push(e) });
  assert.equal(res.status, 200);
  const [messages = null] = line.replies();
  return { messages, line, logs };
}

const codeIn = (messages) => messages.map((m) => m.text ?? '').join('\n').match(/\/i\/([A-Z2-9]{8})/)?.[1];
const texts = (messages) => messages.map((m) => m.text ?? m.template?.text);

/** 管理者が契約を登録し、代表者が招待コードで登録するところまで */
async function contractWithOwner(name = 'テスト福祉会', env = {}) {
  const { messages } = await send(msg('Uadmin', `契約登録 ${name}`));
  const code = codeIn(messages);
  await send(msg('Uowner', `招待コード ${code}`), { env });
  return code;
}

async function staffInviteCode() {
  const { messages } = await send(pb('Uowner', 'm=invite'));
  return codeIn(messages);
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
  assert.match(messages[2].text, new RegExp(`${BASE}/i/[A-Z2-9]{8}`));
  const [invite] = await t.db.query('SELECT role, created_by FROM invites');
  assert.deepEqual(invite, { role: 'owner', created_by: 'Uadmin' });
});

test('「契約登録」だけだと、法人名を聞き返す', async () => {
  const { messages } = await send(msg('Uadmin', '契約登録'));
  assert.match(messages[0].text, /法人名/);
});

test('招待コードで代表者になり、会員用リッチメニューに切り替わる', async () => {
  const { messages } = await send(msg('Uadmin', '契約登録 テスト福祉会'));
  const code = codeIn(messages);
  const line = fakeLine({ profiles });
  const res = await send(msg('Uowner', `招待コード ${code.slice(0, 4)}-${code.slice(4)}`), {
    env: { MEMBER_RICHMENU_ID: 'richmenu-member' },
    line,
  });
  assert.deepEqual(texts(res.messages), [TEXTS.registered('テスト福祉会', 'owner')]);
  assert.ok(line.calls.some((c) => c.method === 'POST' && c.path === '/v2/bot/user/Uowner/richmenu/richmenu-member'));
  const [row] = await t.db.query(`SELECT display_name, role FROM line_users WHERE line_user_id = 'Uowner'`);
  assert.deepEqual(row, { display_name: '山田 太郎', role: 'owner' });
});

test('招待コードは全角・小文字・ハイフンなしでも読める', async () => {
  const { messages } = await send(msg('Uadmin', '契約登録 A'));
  const code = codeIn(messages);
  const fullWidth = code.toLowerCase().replace(/[a-z0-9]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  const res = await send(msg('Uowner', fullWidth));
  assert.deepEqual(texts(res.messages), [TEXTS.registered('A', 'owner')]);
});

test('招待コードがまちがい・使用済み・期限切れのときは、それぞれ案内する', async () => {
  assert.deepEqual(texts((await send(msg('Uother', '招待コード ZZZZ-2222'))).messages), [TEXTS.codeNotFound]);
  assert.deepEqual(texts((await send(msg('Uother', '招待コード 123'))).messages), [TEXTS.codeNotFound]);

  const code = await contractWithOwner();
  assert.deepEqual(texts((await send(msg('Uother', `招待コード ${code}`))).messages), [TEXTS.codeUsed]);

  const staffCode = await staffInviteCode();
  await t.db.query(`UPDATE invites SET expires_at = now() - interval '1 minute' WHERE code = $1`, [staffCode]);
  assert.deepEqual(texts((await send(msg('Uother', staffCode))).messages), [TEXTS.codeExpired]);
});

test('すでに会員の人が招待コードを送っても、二重に登録しない', async () => {
  await contractWithOwner('A');
  const staffCode = await staffInviteCode();
  const same = await send(msg('Uowner', staffCode));
  assert.deepEqual(texts(same.messages), ['すでに「A」の代表者として登録されています。']);

  const { messages } = await send(msg('Uadmin', '契約登録 B'));
  const other = await send(msg('Uowner', codeIn(messages)));
  assert.deepEqual(texts(other.messages), [TEXTS.otherContract]);
  const unused = await t.db.query('SELECT count(*)::int AS n FROM invites WHERE used_at IS NULL');
  assert.equal(unused[0].n, 2, '使えなかったコードは残る');
});

test('代表者は担当者を招待でき、担当者は招待できない。一覧には両方が出る', async () => {
  await contractWithOwner('A');
  const { messages } = await send(msg('Uowner', '担当者を招待'));
  assert.match(messages[0].template.text, /担当者の招待をつくりました/);
  assert.match(messages[1].text, /「A」の担当者として登録できます/);
  const code = codeIn(messages);
  const [invite] = await t.db.query('SELECT role, (expires_at - created_at) AS ttl FROM invites WHERE code = $1', [code]);
  assert.equal(invite.role, 'staff');

  assert.deepEqual(texts((await send(msg('Ustaff', `招待コード ${code}`))).messages), [TEXTS.registered('A', 'staff')]);
  assert.deepEqual(texts((await send(pb('Ustaff', 'm=invite'))).messages), [TEXTS.ownerOnly]);

  const list = await send(pb('Ustaff', 'm=members'));
  assert.equal(list.messages[0].text, '「A」の登録者\n代表者：山田 太郎\n担当者：佐藤 花子');
});

test('［契約・担当者］は、代表者には招待と一覧、担当者には一覧だけを出す', async () => {
  await contractWithOwner('A');
  const owner = await send(pb('Uowner', 'm=contract'));
  assert.deepEqual(owner.messages[0].template.actions.map((a) => a.data), ['m=invite', 'm=members']);
  await send(msg('Ustaff', await staffInviteCode()));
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

test('データベースに届かないとき：招待コードにはやり直しのお願い、ふつうの質問には何も返さない', async () => {
  const broken = {
    query: async () => {
      throw new Error('db down');
    },
    transaction: async () => {
      throw new Error('db down');
    },
  };
  const code = await send(msg('Uother', '招待コード ABCD-EF23'), { db: broken });
  assert.deepEqual(texts(code.messages), [TEXTS.error]);
  const free = await send(msg('Uother', '求人のことで相談です'), { db: broken });
  assert.equal(free.messages, null);
  assert.ok(free.logs.length >= 1);
});

test('法人名が長くて［LINEで送る］のリンクがLINEの上限を超えるときは、文だけで返す', () => {
  const messages = inviteMessages({
    invite: { code: 'ABCD2345', role: 'owner', expires_at: new Date() },
    organizationName: 'と'.repeat(100),
    baseUrl: BASE,
    intro: '招待です。',
  });
  assert.equal(messages[0].type, 'text');
  assert.match(messages[1].text, /\/i\/ABCD2345/);
});
