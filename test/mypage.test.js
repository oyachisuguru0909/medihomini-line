// 会員ページ（LIFF）と、その窓口を確かめる。データベースはPGlite、LINEはにせもの（IDトークンは「id-ユーザーID」）。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleMemberApi, MEMBER_TEXTS } from '../lib/member-api.js';
import { handleLiffMypage } from '../lib/liff-mypage.js';
import { handleWebhook } from '../lib/webhook.js';
import { TEXTS } from '../lib/handler.js';
import { createOrganization } from '../lib/store.js';
import { saveFacility, saveJobPosting } from '../lib/karte.js';
import { createTestDb, fakeLine } from './helpers.js';

const env = {
  LINE_CHANNEL_SECRET: 'line-secret',
  LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
  LIFF_ID: '2013274470-Lk9GuVNi',
  LIFF_MYPAGE_ID: '2013274470-Mypage01',
  STRIPE_SECRET_KEY: 'sk_test_x',
};

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

async function seed() {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  await t.db.query("INSERT INTO line_users (line_user_id, display_name, organization_id, role) VALUES ('Uowner', '山田', $1, 'owner'), ('Ustaff', '佐藤', $1, 'staff')", [org.id]);
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', status: 'active' });
  const [m] = await t.db.query(
    `INSERT INTO manuscripts (job_posting_id, fields, issues, model, usage) VALUES ($1, $2::jsonb, '[{"code":"x"}]'::jsonb, 'claude-opus-5-5', '{"output_tokens":100}'::jsonb) RETURNING id`,
    [j.id, JSON.stringify({ title: '未経験から療育のプロへ', duties: '仕事内容の本文' })],
  );
  await t.db.query(
    "INSERT INTO revision_requests (organization_id, job_posting_id, base_manuscript_id, field_key, reason, requested_by, status) VALUES ($1, $2, $3, 'title', 'more', 'Ustaff', 'queued')",
    [org.id, j.id, m.id],
  );
  const other = await createOrganization(t.db, '別の法人');
  await t.db.query("INSERT INTO line_users (line_user_id, organization_id, role) VALUES ('Uother', $1, 'owner')", [other.id]);
  return { org, j, manuscriptId: m.id };
}

async function call(user, action, payload = {}, e = env) {
  const req = new Request('https://medihomini-line.vercel.app/api/member', { method: 'POST', body: JSON.stringify({ idToken: user ? `id-${user}` : 'bad', action, ...payload }) });
  const res = await handleMemberApi(req, e, { db: t.db, fetch: fakeLine(), log: () => {} });
  return { status: res.status, body: await res.json() };
}

test('会員ページ：自分の契約・求人と原稿・ご依頼と改善案の状況・今月の残りの回数を見られる', async () => {
  const { org, j, manuscriptId } = await seed();
  const [mr] = await t.db.query(
    "INSERT INTO member_requests (organization_id, job_posting_id, requested_by, instruction, request_key, status) VALUES ($1, $2, 'Uowner', 'タイトルに未経験OKを入れて、スカウトは保育士に送ってほしい。研修のことも書いてほしい', 'k1', 'done'), ($1, $2, 'Uowner', NULL, 'k2', 'forwarded') RETURNING id",
    [org.id, j.id],
  );
  await t.db.query(
    "INSERT INTO revision_requests (organization_id, job_posting_id, field_key, reason, requested_by, status, member_request_id) VALUES ($1, $2, 'scout', 'request', 'Uowner', 'proposed', $3)",
    [org.id, j.id, mr.id],
  );
  const { status, body } = await call('Ustaff', 'home');
  assert.equal(status, 200);
  assert.equal(body.organization.name, '社会福祉法人テスト会');
  assert.equal(body.organization.statusLabel, '利用中');
  assert.ok(new Date(body.organization.minTermEnd) > new Date(body.organization.startedAt));
  assert.deepEqual(body.me, { role: 'staff', roleLabel: '担当者', name: '佐藤' });
  assert.deepEqual(body.jobs.map((j) => [j.label, j.statusLabel, j.manuscriptId]), [['すまいる清須・児童指導員（正職員）', '掲載中', manuscriptId]]);
  assert.deepEqual(body.revisions.map((r) => [r.label, r.statusLabel]), [
    ['すまいる清須・児童指導員／スカウトの作戦と送る相手', '案が届いています'],
    ['すまいる清須・児童指導員／訴求文タイトル', '反映待ち'],
  ]);
  assert.deepEqual(body.requests.map((r) => [r.text, r.statusLabel]), [
    ['おまかせで見直す', '担当が確認します（回数に数えません）'],
    ['タイトルに未経験OKを入れて、スカウトは保育士に送ってほしい。研修のことも書いてほしい', '案をお送りしました'],
  ]);
  assert.deepEqual(body.revisionLimit, { used: 2, limit: 4 }, '依頼1回＋ボタンで選んでいたころの依頼1回。担当へ回した依頼は数えない');

  const m = await call('Ustaff', 'manuscript', { id: manuscriptId });
  assert.equal(m.body.manuscript.fields.title, '未経験から療育のプロへ');
  assert.equal(m.body.manuscript.issues, undefined, '運営向けの情報は渡さない');
  assert.equal(m.body.manuscript.usage, undefined);
});

test('会員ページ：ほかの契約の原稿は見えない。会員でない人・ログインできない人は断る', async () => {
  const { manuscriptId } = await seed();
  assert.equal((await call('Uother', 'manuscript', { id: manuscriptId })).status, 404);
  assert.deepEqual((await call('Uother', 'home')).body.jobs, []);
  const stranger = await call('Ustranger', 'home');
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.message, MEMBER_TEXTS.notMember);
  assert.equal((await call(null, 'home')).status, 401);
});

test('会員ページ：カードの変更は代表者だけ（期限つきのリンクを返す）', async () => {
  await seed();
  const staff = await call('Ustaff', 'card');
  assert.equal(staff.status, 403);
  assert.equal(staff.body.message, MEMBER_TEXTS.ownerOnly);
  const owner = await call('Uowner', 'card');
  assert.match(owner.body.url, /^https:\/\/medihomini-line\.vercel\.app\/api\/card\?t=[\w-]{22}$/);
});

test('会員ページのLIFF：IDと12項目の名前を渡す。設定がなければ準備中。［会員ページ］のボタンはリンクを返す', async () => {
  const html = await handleLiffMypage(new Request('https://x/api/liff/mypage'), { ...env, VERCEL_GIT_COMMIT_SHA: 'abcdef1234' }).text();
  assert.ok(html.includes('"liffId":"2013274470-Mypage01"'));
  assert.ok(html.includes('<script src="/mypage.js?v=abcdef1"></script>'));
  assert.equal(handleLiffMypage(new Request('https://x'), {}).status, 503);

  await seed();
  const send = async (e) => {
    const body = JSON.stringify({ events: [{ type: 'postback', replyToken: 'rt', source: { type: 'user', userId: 'Ustaff' }, postback: { data: 'm=mypage' } }] });
    const line = fakeLine();
    await handleWebhook(new Request('https://x/api/webhook', { method: 'POST', headers: { 'x-line-signature': createHmac('sha256', e.LINE_CHANNEL_SECRET).update(body).digest('base64') }, body }), e, { fetch: line, db: t.db, log: () => {} });
    return line.replies()[0][0];
  };
  assert.equal((await send(env)).template.actions[0].uri, 'https://liff.line.me/2013274470-Mypage01');
  assert.equal((await send({ ...env, LIFF_MYPAGE_ID: '' })).text, TEXTS.preparing);
});
