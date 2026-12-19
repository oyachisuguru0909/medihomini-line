import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ensureMemberRichMenu,
  memberRichMenuDefinition,
  getMemberRichMenuId,
  resetMemberRichMenuCache,
  MEMBER_MENU_SETTING,
} from '../lib/richmenu.js';
import { createOrganization, createInvite, redeemInvite, getSetting } from '../lib/store.js';
import { createTestDb, fakeLine } from './helpers.js';

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  await t.reset();
  resetMemberRichMenuCache();
});

const image = Buffer.from('fake-png-v1');
const opts = (line, img = image) => ({ accessToken: 'token', image: img, fetchImpl: line });
const calls = (line, method, pathPart) => line.calls.filter((c) => c.method === method && c.url.includes(pathPart));

async function addMember(userId) {
  const org = await createOrganization(t.db, 'A');
  const invite = await createInvite(t.db, { organizationId: org.id, role: 'owner' });
  await redeemInvite(t.db, { code: invite.code, userId });
}

test('会員用メニューの4つのボタンは、画像の左上・右上・左下・右下に重ならず並ぶ', () => {
  const def = memberRichMenuDefinition();
  assert.deepEqual(def.size, { width: 2500, height: 1686 });
  assert.ok(def.chatBarText.length <= 14);
  assert.deepEqual(def.areas.map((a) => a.action.data), ['m=jobmedley', 'm=consult', 'm=mypage', 'm=contract']);
  const area = def.areas.reduce((sum, a) => sum + a.bounds.width * a.bounds.height, 0);
  assert.equal(area, 2500 * 1686, 'すき間も重なりもない');
  for (const a of def.areas) assert.ok(a.action.label.length <= 20);
});

test('はじめて：つくって、画像を付けて、IDを残し、今いる会員全員に表示する', async () => {
  await addMember('U1');
  await addMember('U2');
  const line = fakeLine();
  const result = await ensureMemberRichMenu(t.db, opts(line));
  assert.deepEqual(result, { richMenuId: 'richmenu-1', created: true, linked: 2 });
  const upload = line.calls.find((c) => c.url.startsWith('https://api-data.line.me/v2/bot/richmenu/richmenu-1/content'));
  assert.equal(upload.init.headers['Content-Type'], 'image/png');
  assert.deepEqual(calls(line, 'POST', '/richmenu/bulk/link')[0].body, { richMenuId: 'richmenu-1', userIds: ['U1', 'U2'] });
  assert.equal((await getSetting(t.db, MEMBER_MENU_SETTING)).richMenuId, 'richmenu-1');
});

test('画像もボタンも同じなら、何もしない（デプロイのたびに増えない）', async () => {
  const richMenus = new Set();
  await ensureMemberRichMenu(t.db, opts(fakeLine({ richMenus })));
  const line = fakeLine({ richMenus });
  const result = await ensureMemberRichMenu(t.db, opts(line));
  assert.equal(result.created, false);
  assert.equal(calls(line, 'POST', '/v2/bot/richmenu').length, 0);
});

test('画像を変えたら、新しいものを登録して古いものを消す', async () => {
  const richMenus = new Set();
  await ensureMemberRichMenu(t.db, opts(fakeLine({ richMenus })));
  const line = fakeLine({ richMenus });
  const result = await ensureMemberRichMenu(t.db, opts(line, Buffer.from('fake-png-v2')));
  assert.equal(result.richMenuId, 'richmenu-2');
  assert.equal(calls(line, 'DELETE', '/richmenu/richmenu-1').length, 1);
  assert.deepEqual([...richMenus], ['richmenu-2']);
});

test('LINE側で消えていたら、つくり直す', async () => {
  const richMenus = new Set();
  await ensureMemberRichMenu(t.db, opts(fakeLine({ richMenus })));
  richMenus.clear();
  const result = await ensureMemberRichMenu(t.db, opts(fakeLine({ richMenus })));
  assert.equal(result.created, true);
});

test('画像の登録に失敗したら、画像なしのメニューを消して、前のIDのままにする', async () => {
  const richMenus = new Set();
  await ensureMemberRichMenu(t.db, opts(fakeLine({ richMenus })));
  const line = fakeLine({ richMenus, failUpload: true });
  await assert.rejects(ensureMemberRichMenu(t.db, opts(line, Buffer.from('broken'))));
  assert.equal(calls(line, 'DELETE', '/richmenu/richmenu-2').length, 1);
  assert.equal((await getSetting(t.db, MEMBER_MENU_SETTING)).richMenuId, 'richmenu-1');
});

test('会員用メニューのIDは、データベースから読む（環境変数があればそちらを優先）', async () => {
  assert.equal(await getMemberRichMenuId(t.db, {}), null);
  await ensureMemberRichMenu(t.db, opts(fakeLine()));
  assert.equal(await getMemberRichMenuId(t.db, {}), 'richmenu-1');
  assert.equal(await getMemberRichMenuId(t.db, { MEMBER_RICHMENU_ID: 'override' }), 'override');
});

test('会員用メニューの画像は、LINEの決まり（2500×1686のPNG、1MB以下）を守っている', async () => {
  const png = await readFile(new URL('../assets/richmenu-member.png', import.meta.url));
  assert.ok(png.length < 1024 * 1024, `${png.length} bytes`);
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(png.readUInt32BE(16), 2500);
  assert.equal(png.readUInt32BE(20), 1686);
});
