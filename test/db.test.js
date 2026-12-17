import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { migrate, MIGRATIONS } from '../lib/migrate.js';
import {
  recordFollow,
  recordUnfollow,
  findMember,
  createOrganization,
  createInvite,
  findInvite,
  redeemInvite,
  listMembers,
  listOrganizations,
} from '../lib/store.js';
import { TOKEN_RE } from '../lib/invite.js';
import { createTestDb, fromPglite } from './helpers.js';

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  await t.reset();
});

test('表づくりは2回目以降は何もしない', async () => {
  assert.deepEqual(await migrate(t.db), []);
  const rows = await t.db.query('SELECT version FROM schema_migrations');
  assert.deepEqual(rows.map((r) => r.version), MIGRATIONS.map((m) => m.version));
});

test('表づくりの途中で失敗したら、その版は丸ごと取り消され、記録も残らない', async () => {
  const db = fromPglite(new PGlite());
  const broken = [{ version: 1, name: 'broken', statements: ['CREATE TABLE a (id int)', 'CREATE TABLE nope ('] }];
  await assert.rejects(migrate(db, broken));
  assert.deepEqual(await db.query('SELECT * FROM schema_migrations'), []);
  const tables = await db.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'a'`);
  assert.equal(tables.length, 0);
});

test('友だち追加とブロックを記録する（再追加でブロックの記録は消える）', async () => {
  await recordFollow(t.db, 'U1', '山田');
  await recordUnfollow(t.db, 'U1');
  let [row] = await t.db.query('SELECT * FROM line_users');
  assert.equal(row.display_name, '山田');
  assert.ok(row.unfollowed_at instanceof Date);
  await recordFollow(t.db, 'U1', null);
  [row] = await t.db.query('SELECT * FROM line_users');
  assert.equal(row.unfollowed_at, null);
  assert.equal(row.display_name, '山田', '名前が取れなかったときは前の名前を残す');
});

test('招待で代表者になれる。招待は1回しか使えない', async () => {
  const org = await createOrganization(t.db, 'テスト福祉会');
  const invite = await createInvite(t.db, { organizationId: org.id, role: 'owner', createdBy: 'Uadmin' });
  assert.match(invite.code, TOKEN_RE);
  const days = (invite.expires_at - Date.now()) / 86400000;
  assert.ok(days > 29.9 && days <= 30, `代表者の招待は30日: ${days}`);

  assert.deepEqual(await redeemInvite(t.db, { code: invite.code, userId: 'U1', displayName: '山田' }), {
    organization_id: org.id,
    role: 'owner',
  });
  const member = await findMember(t.db, 'U1');
  assert.equal(member.organization_name, 'テスト福祉会');
  assert.equal(member.role, 'owner');

  assert.equal(await redeemInvite(t.db, { code: invite.code, userId: 'U2' }), null, '使用済み');
  const used = await findInvite(t.db, invite.code);
  assert.equal(used.used_by, 'U1');
});

test('期限切れの招待は使えない', async () => {
  const org = await createOrganization(t.db, 'A');
  const invite = await createInvite(t.db, { organizationId: org.id, role: 'staff' });
  await t.db.query(`UPDATE invites SET expires_at = now() - interval '1 minute' WHERE code = $1`, [invite.code]);
  assert.equal((await findInvite(t.db, invite.code)).expired, true);
  assert.equal(await redeemInvite(t.db, { code: invite.code, userId: 'U1' }), null);
});

test('すでに別の契約に入っている人は、招待を使えず、招待も減らない', async () => {
  const a = await createOrganization(t.db, 'A');
  const b = await createOrganization(t.db, 'B');
  const ia = await createInvite(t.db, { organizationId: a.id, role: 'owner' });
  const ib = await createInvite(t.db, { organizationId: b.id, role: 'staff' });
  await redeemInvite(t.db, { code: ia.code, userId: 'U1' });
  assert.equal(await redeemInvite(t.db, { code: ib.code, userId: 'U1' }), null);
  assert.equal((await findInvite(t.db, ib.code)).used_at, null);
  assert.equal((await findMember(t.db, 'U1')).organization_name, 'A');
});

test('友だち追加済みの人も、招待で会員になれる（名前は残る）', async () => {
  await recordFollow(t.db, 'U1', '佐藤');
  const org = await createOrganization(t.db, 'A');
  const invite = await createInvite(t.db, { organizationId: org.id, role: 'staff' });
  await redeemInvite(t.db, { code: invite.code, userId: 'U1' });
  const member = await findMember(t.db, 'U1');
  assert.equal(member.role, 'staff');
  assert.equal(member.display_name, '佐藤');
});

test('招待の合言葉が重なったときは作り直す', async () => {
  const org = await createOrganization(t.db, 'A');
  const codes = ['AAAAAAAA', 'AAAAAAAA', 'BBBBBBBB'];
  const generate = () => codes.shift();
  assert.equal((await createInvite(t.db, { organizationId: org.id, role: 'staff', generate })).code, 'AAAAAAAA');
  assert.equal((await createInvite(t.db, { organizationId: org.id, role: 'staff', generate })).code, 'BBBBBBBB');
});

test('登録者の一覧は代表者が先。契約一覧は人数つき', async () => {
  const org = await createOrganization(t.db, 'A');
  for (const [userId, role, name] of [['U2', 'staff', '佐藤'], ['U1', 'owner', '山田'], ['U3', 'staff', null]]) {
    const invite = await createInvite(t.db, { organizationId: org.id, role });
    await redeemInvite(t.db, { code: invite.code, userId, displayName: name });
  }
  const members = await listMembers(t.db, org.id);
  assert.deepEqual(members.map((m) => m.role), ['owner', 'staff', 'staff']);
  await createOrganization(t.db, 'B');
  const orgs = await listOrganizations(t.db);
  assert.deepEqual(orgs.map((o) => [o.name, o.owners, o.staff]), [['B', 0, 0], ['A', 1, 2]]);
});
