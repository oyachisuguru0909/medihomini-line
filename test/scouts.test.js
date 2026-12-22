// スカウト文づくり（カルテのページから。Opusの1段軽い設定）を確かめる。
// データベースはPGlite、LINE・Claude（ふつうのMessages API）はにせもの。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createOrganization } from '../lib/store.js';
import { saveFacility, saveJobPosting } from '../lib/karte.js';
import { handleAdminApi } from '../lib/admin.js';
import { parseScout, scoutWarnings, scoutParams, writeScout, ScoutError } from '../lib/scouts.js';
import { monthSpendYen } from '../lib/usage.js';
import { createTestDb, fakeLine, routeFetch } from './helpers.js';

const env = { LINE_CHANNEL_ACCESS_TOKEN: 'line-token', LIFF_ID: '2013274470-Lk9GuVNi', ADMIN_LINE_USER_IDS: 'Uadmin', ANTHROPIC_API_KEY: 'sk-ant-test' };
const PROFILE = '保有資格：保育士\n経験：保育園で5年（3〜5歳児クラス担任）\n希望：土日休み、清須市内、正職員\n自己PR：子どもの「できた」を一緒に喜べる仕事がしたいです。';
const ANSWER = `【切り口】
経験者
【件名】
保育園での5年の経験を、放デイで活かしませんか
【本文】
3〜5歳児の担任をされてきた方にぜひ知ってほしくて、ご連絡しました。
「できた」を一緒に喜べる療育を、少人数でじっくり。
✓ 月給24万円〜
✓ 土日祝休み
✓ 清須市・駅から徒歩5分
見学や面談だけでも大丈夫です。お電話・メッセージでのご質問もお気軽にどうぞ。`;

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

async function seed() {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス', prefecture: '愛知県', city: '清須市' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', salary: '月給24万円〜', holidays: '土日祝', status: 'active', scoutPlan: '推すこと：少人数・土日休み\n送る相手：保育士・児童指導員任用資格のある方、清須市から30分以内' });
  return { org, f, j };
}

function fakeMessages(answer = () => ANSWER) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const a = answer(body);
    if (typeof a === 'number') return new Response(JSON.stringify({ error: { type: 'overloaded_error', message: 'busy' } }), { status: a });
    return new Response(JSON.stringify({ model: body.model, stop_reason: 'end_turn', usage: { input_tokens: 3000, output_tokens: 2000 }, content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: a }] }));
  };
  fn.calls = calls;
  return fn;
}

test('答えを件名・本文・切り口に分け、決まりに合わないところを知らせる', () => {
  const s = parseScout(ANSWER);
  assert.equal(s.angle, '経験者');
  assert.equal(s.title, '保育園での5年の経験を、放デイで活かしませんか');
  assert.match(s.body, /^3〜5歳児/);
  assert.match(s.body, /お気軽にどうぞ。$/);
  assert.deepEqual(scoutWarnings(s), []);

  const bad = scoutWarnings({ title: 'あ'.repeat(31), body: 'ご経歴を拝見し、ぴったりだと感じました。女性歓迎です。' });
  assert.equal(bad.length, 6);
  assert.ok(bad.some((w) => w.includes('30文字')));
  assert.ok(bad.some((w) => w.includes('拝見し')));
  assert.ok(bad.some((w) => w.includes('性別や年齢')));
  assert.equal(parseScout('なにか').angle, 'その他');
});

test('頭脳への依頼：Opusの1段軽い設定、毎回同じ指示はキャッシュ、求人・原稿・作戦・プロフィールを渡す', () => {
  const p = scoutParams({
    input: { facilityName: 'すまいる清須', jobType: '児童指導員', otherTitles: ['ほかの求人'] },
    fields: { title: 'タイトル', appeal: '<div><p>✔ 月給24万円〜</p></div>', hours: '9:00〜18:00' },
    scoutPlan: '推すこと：少人数',
    profile: PROFILE,
  });
  assert.equal(p.model, 'claude-opus-5-5');
  assert.equal(p.effort, 'high');
  assert.equal(p.system[0].cache_control.type, 'ephemeral');
  const c = p.messages[0].content;
  assert.match(c, /【事業所名】すまいる清須/);
  assert.match(c, /✔ 月給24万円〜/); // 訴求文は見た目の文字だけ
  assert.doesNotMatch(c, /<div>/);
  assert.match(c, /■ 勤務時間・休憩時間\n9:00〜18:00/);
  assert.match(c, /推すこと：少人数/);
  assert.match(c, /保育園で5年/);
  assert.doesNotMatch(c, /新規作成してください/);
  assert.doesNotMatch(c, /ほかの求人/);
});

test('カルテのページからつくる：プロフィールと文は残さず、日時・求人・切り口だけ記録。月の上限で止める', async () => {
  const { org, j } = await seed();
  const claude = fakeMessages();
  const apis = routeFetch({ line: fakeLine({ profiles: { Uadmin: '管理者' } }), claude });
  const call = async (payload, e = env) => {
    const req = new Request('https://x/api/app/admin', { method: 'POST', body: JSON.stringify({ idToken: 'id-Uadmin', action: 'scout', ...payload }) });
    const res = await handleAdminApi(req, e, { db: t.db, fetch: apis, log: () => {}, sleep: async () => {} });
    return { status: res.status, body: await res.json() };
  };

  const r = await call({ jobPostingId: j.id, profile: PROFILE });
  assert.equal(r.status, 200);
  assert.equal(r.body.scout.angle, '経験者');
  assert.equal(r.body.scout.left, 299);
  assert.ok(r.body.scout.yen > 0);
  assert.equal(claude.calls.length, 1);
  assert.match(claude.calls[0].messages[0].content, /送る相手：保育士/);

  const rows = await t.db.query('SELECT * FROM scout_drafts');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].organization_id, org.id);
  assert.equal(rows[0].angle, '経験者');
  assert.equal(rows[0].created_by, 'Uadmin');
  assert.doesNotMatch(JSON.stringify(rows[0]), /保育園|活かしませんか/);
  // スカウトは回数で区切るので、仕組みからの改善案の上限金額には足さない
  assert.equal(await monthSpendYen(t.db, org.id), 0);

  // プロフィールがない・短い
  const empty = await call({ jobPostingId: j.id, profile: '保育士' });
  assert.equal(empty.status, 400);
  assert.match(empty.body.message, /プロフィールを貼って/);
  assert.equal(claude.calls.length, 1);

  // カルテの一覧に今月の数が出る
  const karte = await (await handleAdminApi(new Request('https://x', { method: 'POST', body: JSON.stringify({ idToken: 'id-Uadmin', action: 'karte' }) }), env, { db: t.db, fetch: apis, log: () => {} })).json();
  assert.deepEqual(karte.scouts, { counts: [{ organization_id: org.id, n: 1 }], limit: 300 });

  // 月の上限
  const limited = await call({ jobPostingId: j.id, profile: PROFILE }, { ...env, SCOUT_MONTHLY_LIMIT: '1' });
  assert.equal(limited.status, 400);
  assert.match(limited.body.message, /1回までです/);
  assert.equal(claude.calls.length, 1);
});

test('頭脳が答えられないときは記録しない', async () => {
  const { j } = await seed();
  await assert.rejects(
    writeScout(t.db, { jobPostingId: j.id, profile: PROFILE, env, fetchImpl: fakeMessages(() => 'すみません'), sleep: async () => {} }),
    ScoutError,
  );
  await assert.rejects(writeScout(t.db, { jobPostingId: j.id, profile: PROFILE, env, fetchImpl: fakeMessages(() => 400), sleep: async () => {} }));
  assert.equal((await t.db.query('SELECT * FROM scout_drafts')).length, 0);
  await assert.rejects(writeScout(t.db, { jobPostingId: 999, profile: PROFILE, env, fetchImpl: fakeMessages() }), /求人が見つかりません/);
});
