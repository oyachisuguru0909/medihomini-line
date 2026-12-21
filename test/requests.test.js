// 会員の見直しの依頼（文でまとめて／おまかせ）の部品を確かめる：頭脳への依頼文・答えの分け方・同じ依頼の見分け方・使用額・カルテのスカウトの欄。
// LINEの入口から通しての流れは test/revisions.test.js
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { FIELDS, AUTO_INSTRUCTION, parseRequestResult, requestParams } from '../lib/brain/manuscript.js';
import { requestKey, startMemberRequest, submitMemberRequest } from '../lib/requests.js';
import { memberRevisionsUsed } from '../lib/revisions.js';
import { monthSpendYen } from '../lib/usage.js';
import { MONTHLY_TEXTS } from '../lib/monthly.js';
import { createOrganization } from '../lib/store.js';
import { getKarte, saveFacility, saveJobPosting } from '../lib/karte.js';
import { lastCompleteWeek, addDays } from '../lib/weeks.js';
import { createTestDb, fakeBatches, succeeded } from './helpers.js';

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

const MANUSCRIPT = Object.fromEntries(FIELDS.map((f) => [f.key, f.key === 'appeal' ? '<div><p>✔ 月給24万円〜</p></div>' : `${f.label}の本文`]));

async function seed() {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', status: 'active', scoutPlan: '推すこと：\n・運動療育\n送る相手：\n・児童指導員の経験者' });
  await t.db.query('INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, $2::jsonb)', [j.id, JSON.stringify(MANUSCRIPT)]);
  return { org, f, j };
}

test('依頼の答えを分ける：直せる項目の案だけ取り出し（条件の項目・知らない見出しは捨てる）、「なし」だけのブロックは書かなかったものとする', () => {
  const out = parseRequestResult(`【会員へのひとこと】
タイトルと研修の書き方を見直しました。

【項目：訴求文タイトル】
【案1】
A案

【案2】
B案

【項目：給与の備考】
【案1】
月給30万円

【項目：よくわからない】
【案1】
X

【項目：教育体制・研修】
【案1】
研修✅あり

【項目：訴求文】
【案1】
<div>
<p>✔ 月給24万円〜</p>
</div>

【スカウト】
（なし）

【担当への連絡】
・特になし`);
  assert.equal(out.note, 'タイトルと研修の書き方を見直しました。');
  assert.deepEqual(out.fields, [
    { key: 'title', options: ['A案', 'B案'] },
    { key: 'training', options: ['研修✔あり'] },
    { key: 'appeal', options: ['<div><p>✔ 月給24万円〜</p></div>'] },
  ]);
  assert.equal(out.scout, null);
  assert.equal(out.admin, null);
  assert.deepEqual(parseRequestResult('ただの文'), { note: null, fields: [], scout: null, admin: null });
});

test('頭脳への依頼文：会員の文・時期・数字の手がかり・いまのスカウトの作戦を入れる。文がなければおまかせ', () => {
  const p = requestParams(MANUSCRIPT, {
    instruction: '  タイトルを変えたい  ',
    input: { facilityName: 'すまいる清須', jobType: '児童指導員' },
    scoutPlan: '推すこと：運動療育',
    context: 'ジョブメドレーの週ごとの数字（古い順）',
    month: 1,
  });
  const content = p.messages[0].content;
  assert.match(content, /【会員の依頼】\nタイトルを変えたい\n/);
  assert.match(content, /【いまの時期】1月。/);
  assert.match(content, /【数字と見立ての手がかり】\nジョブメドレーの週ごとの数字/);
  assert.match(content, /【いまのスカウトの作戦と送る相手】\n推すこと：運動療育/);
  assert.match(content, /直せる項目は「訴求文タイトル」「訴求文」「仕事内容」「教育体制・研修」「待遇」「歓迎要件」だけ/);
  assert.match(content, /【事業所名】すまいる清須/);
  assert.deepEqual(p.output_config, { effort: 'max' });
  assert.ok(p.system[0].cache_control, '知識の部分はキャッシュする');
  assert.match(requestParams(MANUSCRIPT).messages[0].content, new RegExp(`【会員の依頼】\\n${AUTO_INSTRUCTION.slice(0, 4)}`));
});

test('同じ依頼の見分け方：空白の違いは同じ。求人が違えば別。おまかせと文は別', () => {
  assert.equal(requestKey(1, 'タイトルを 変えたい\n'), requestKey(1, 'タイトルを　変えたい'));
  assert.notEqual(requestKey(1, 'タイトルを変えたい'), requestKey(2, 'タイトルを変えたい'));
  assert.notEqual(requestKey(1, null), requestKey(1, 'おまかせ'));
  assert.equal(requestKey(1, null), requestKey(1, ''));
});

test('依頼を出すと、カルテのスカウトの欄と数字の手がかりを頭脳に渡す。使用額にも入る', async () => {
  const { org, j } = await seed();
  const week = lastCompleteWeek();
  await t.db.query("INSERT INTO job_metrics (job_posting_id, media, week_start, views, applications) VALUES ($1, 'jobmedley', $2::date, 30, 0), ($1, 'jobmedley', $3::date, 28, 0)", [j.id, week, addDays(week, -7)]);
  const claude = fakeBatches({ answer: () => succeeded('') });
  const r = await startMemberRequest(t.db, { organizationId: org.id, jobPostingId: j.id, instruction: 'スカウトは保育士にも', userId: 'Uowner' });
  assert.ok(r.request);
  await submitMemberRequest(t.db, r.request.id, { env: { ANTHROPIC_API_KEY: 'sk-ant-test' }, fetchImpl: claude, sleep: async () => {} });
  const content = claude.created()[0].params.messages[0].content;
  assert.match(content, /【いまのスカウトの作戦と送る相手】\n推すこと：\n・運動療育\n送る相手：\n・児童指導員の経験者/);
  assert.match(content, /【数字と見立ての手がかり】\nジョブメドレーの週ごとの数字（古い順）/);
  assert.match(content, /判定：効果不良（応募が2週続けて0件です）/);
  assert.equal(await memberRevisionsUsed(t.db, org.id), 1);

  await t.db.query("UPDATE member_requests SET usage = $1::jsonb", [JSON.stringify({ input_tokens: 0, output_tokens: 100_000 })]);
  assert.equal(await monthSpendYen(t.db, org.id), 155, '会員の依頼の使用額も足す');
});

test('カルテ：スカウトの作戦と送る相手を残せる。送らなかったときは消さない', async () => {
  const { org, j } = await seed();
  const planOf = async () => (await getKarte(t.db)).find((o) => o.id === org.id).facilities[0].jobs[0].scout_plan;
  assert.equal(await planOf(), '推すこと：\n・運動療育\n送る相手：\n・児童指導員の経験者');
  await saveJobPosting(t.db, { id: j.id, jobType: '児童指導員', status: 'active' });
  assert.match(await planOf(), /運動療育/);
  await saveJobPosting(t.db, { id: j.id, jobType: '児童指導員', status: 'active', scoutPlan: '送る相手：保育士' });
  assert.equal(await planOf(), '送る相手：保育士');
});

test('毎月の見直し案のお知らせには、反映すると回数を使うことを書く', () => {
  assert.match(MONTHLY_TEXTS.reviewsIntro(4), /反映すると、今月の見直しの回数を1回使います。毎月4回まで/);
});
