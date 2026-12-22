// 事業所カルテ（事業所・求人・スタッフの声）と、管理者の窓口・原稿づくりの仕事を確かめる。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createOrganization } from '../lib/store.js';
import { getKarte, saveFacility, saveJobPosting, addStaffVoice, deleteStaffVoice, buildManuscriptInput, KarteError } from '../lib/karte.js';
import { handleAdminApi, ADMIN_TEXTS } from '../lib/admin.js';
import { getBrainJob, STALE_AFTER_MS } from '../lib/brain/jobs.js';
import { FIELDS } from '../lib/brain/manuscript.js';
import { handleLiffAdminPage } from '../lib/liff-admin-page.js';
import { handleWebhook } from '../lib/webhook.js';
import { createTestDb, fakeLine, fakeBatches, succeeded, routeFetch } from './helpers.js';

const env = {
  LINE_CHANNEL_SECRET: 'line-secret',
  LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
  LIFF_ID: '2013274470-Lk9GuVNi',
  LIFF_ADMIN_ID: '2013274470-Admin001',
  ADMIN_LINE_USER_IDS: 'Uadmin',
  ANTHROPIC_API_KEY: 'sk-ant-test',
};

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

const SAMPLE = FIELDS.map((f) => `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n■ ${f.label}\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n${f.key === 'appeal' ? '<div><p>✔ 月給24万円〜</p></div>' : `${f.label}の本文`}`).join('\n\n');
/** LINE＋Claude（バッチ）のにせもの */
function fakeApis({ answer = () => succeeded(SAMPLE), endedAfterChecks = 1, createStatus = 200 } = {}) {
  return routeFetch({ line: fakeLine({ profiles: { Uadmin: '管理者' } }), claude: fakeBatches({ answer, endedAfterChecks, createStatus }) });
}

async function admin(action, payload = {}, { user = 'Uadmin', e = env, apis = fakeApis(), pending = [] } = {}) {
  const req = new Request('https://x/api/admin', { method: 'POST', body: JSON.stringify({ idToken: `id-${user}`, action, ...payload }) });
  const res = await handleAdminApi(req, e, { db: t.db, fetch: apis, log: () => {}, waitUntil: (p) => pending.push(p), sleep: async () => {} });
  return { status: res.status, body: await res.json(), apis, pending };
}

async function seed() {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス', prefecture: '愛知県', city: '清須市', features: '駅から徒歩5分' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', salary: '月給24万円〜', workHours: '9:00〜18:00（休憩60分）', status: 'active' });
  return { org, f, j };
}

test('カルテ：事業所・求人・スタッフの声を足して直し、契約ごとにまとめて読める', async () => {
  const { org, f, j } = await seed();
  await saveFacility(t.db, { id: f.id, name: 'すまいる清須', preOpening: true, openingMonth: '2027-04' });
  await saveJobPosting(t.db, { id: j.id, jobType: '児童指導員', salary: '月給25万円〜', status: 'active' });
  const v = await addStaffVoice(t.db, { facilityId: f.id, initials: 'm.t', ageBand: '30代前半', jobType: '児童指導員', years: '3年', qa: [{ q: '決め手は？', a: '見学の雰囲気' }, { q: '', a: '空の質問は捨てる' }] });

  const [o] = await getKarte(t.db);
  assert.equal(o.id, org.id);
  const [fac] = o.facilities;
  assert.equal(fac.pre_opening, true);
  assert.equal(fac.opening_month, '2027-04');
  assert.equal(fac.jobs[0].salary, '月給25万円〜');
  assert.equal(fac.jobs[0].latest_manuscript_id, null);
  assert.equal(fac.voices[0].initials, 'M.T', 'イニシャルは大文字にそろえる');
  assert.deepEqual(fac.voices[0].qa, [{ q: '決め手は？', a: '見学の雰囲気' }]);

  assert.equal(await deleteStaffVoice(t.db, v.id), true);
  assert.equal((await getKarte(t.db))[0].facilities[0].voices.length, 0);
});

test('カルテ：入れ方のまちがいは理由つきで断る', async () => {
  const { f } = await seed();
  await assert.rejects(saveFacility(t.db, { organizationId: 1, name: ' ' }), KarteError);
  await assert.rejects(saveFacility(t.db, { id: f.id, name: 'x', preOpening: true, openingMonth: '来年4月' }), /オープン予定の月/);
  await assert.rejects(saveJobPosting(t.db, { facilityId: f.id, jobType: '' }), /職種/);
  await assert.rejects(addStaffVoice(t.db, { facilityId: f.id, initials: '山田', qa: [{ q: 'a', a: 'b' }] }), /イニシャル/);
  await assert.rejects(addStaffVoice(t.db, { facilityId: f.id, initials: 'A.B', qa: [] }), /質問と答え/);
});

test('頭脳に渡す求人の情報：事業所・求人・実際の声・ほかの求人の原稿のタイトルをまとめる', async () => {
  const { f, j } = await seed();
  await addStaffVoice(t.db, { facilityId: f.id, initials: 'S.K', ageBand: '20代後半', qa: [{ q: 'やりがいは？', a: '子どもの成長' }] });
  const other = await saveJobPosting(t.db, { facilityId: f.id, jobType: '保育士' });
  await t.db.query(`INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, $2::jsonb)`, [other.id, JSON.stringify({ title: '保育士のタイトル' })]);
  await t.db.query(`INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, $2::jsonb)`, [j.id, JSON.stringify({ title: '自分のタイトルは入れない' })]);

  const input = await buildManuscriptInput(t.db, j.id);
  assert.equal(input.facilityName, 'すまいる清須');
  assert.equal(input.jobType, '児童指導員');
  assert.equal(input.workHours, '9:00〜18:00（休憩60分）');
  assert.equal(input.features, '駅から徒歩5分');
  assert.deepEqual(input.staffVoices, [{ initials: 'S.K', ageBand: '20代後半', jobType: null, years: null, qa: [{ q: 'やりがいは？', a: '子どもの成長' }] }]);
  assert.deepEqual(input.otherTitles, ['保育士のタイトル']);
  assert.equal(input.preOpening, false);

  await saveFacility(t.db, { id: f.id, name: 'すまいる清須', preOpening: true, openingMonth: '2027-04' });
  const opening = await buildManuscriptInput(t.db, j.id);
  assert.equal(opening.preOpening, true);
  assert.equal(opening.openingDate, '2027年4月');
  assert.equal(await buildManuscriptInput(t.db, 9999), null);
});

test('管理者の窓口：管理者以外・ログインできない人は断る', async () => {
  assert.equal((await admin('karte', {}, { user: 'Ustranger' })).status, 403);
  const forged = await handleAdminApi(new Request('https://x', { method: 'POST', body: JSON.stringify({ idToken: 'forged', action: 'karte' }) }), env, { db: t.db, fetch: fakeApis(), log: () => {} });
  assert.equal(forged.status, 401);
  const notReady = await admin('karte', {}, { e: { ...env, LIFF_ID: '' } });
  assert.equal(notReady.status, 503);
  assert.equal(notReady.body.message, ADMIN_TEXTS.notReady);
});

test('管理者の窓口：カルテを読み書きできる。まちがいは400で理由を返す', async () => {
  const org = await createOrganization(t.db, 'A法人');
  const saved = await admin('saveFacility', { facility: { organizationId: org.id, name: 'A事業所', serviceType: '児童発達支援' } });
  assert.equal(saved.status, 200);
  const job = await admin('saveJob', { job: { facilityId: saved.body.facility.id, jobType: '保育士' } });
  assert.equal(job.status, 200);
  const bad = await admin('addVoice', { voice: { facilityId: saved.body.facility.id, initials: 'ABC', qa: [{ q: 'a', a: 'b' }] } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /イニシャル/);
  const karte = await admin('karte');
  assert.equal(karte.body.orgs[0].facilities[0].jobs[0].job_type, '保育士');
  assert.ok(karte.body.options.serviceTypes.includes('放課後等デイサービス'));
  assert.equal(karte.body.brainReady, true);
  assert.equal((await admin('karte', {}, { e: { ...env, ANTHROPIC_API_KEY: '' } })).body.brainReady, false);
});

test('原稿をつくる：バッチに出してすぐ返事をし、終わっていれば確認のときに受け取って保存し、LINEで知らせる', async () => {
  const { j } = await seed();
  const apis = fakeApis({ endedAfterChecks: 2 });
  const res = await admin('generate', { jobPostingId: j.id }, { apis });
  assert.equal(res.status, 200);
  const { jobId } = res.body;
  const [request] = apis.claude.created();
  assert.equal(request.custom_id, `job-${jobId}`);
  assert.equal(request.params.model, 'claude-opus-5-5');
  assert.deepEqual(request.params.output_config, { effort: 'max' });
  assert.equal(request.params.stream, undefined, 'バッチではストリームを使わない');
  assert.match(request.params.messages[0].content, /【事業所名】すまいる清須/);

  const first = (await admin('job', { id: jobId }, { apis })).body.job;
  assert.equal(first.status, 'running', '1回目の確認ではまだ終わっていない');
  // すぐにもう一度確かめても、間をあけるまではAPIを呼ばない
  const checks = () => apis.claude.calls.filter((c) => c.method === 'GET').length;
  const before = checks();
  await admin('job', { id: jobId }, { apis });
  assert.equal(checks(), before);
  await t.db.query("UPDATE brain_jobs SET checked_at = now() - interval '1 minute'");

  const job = (await admin('job', { id: jobId }, { apis })).body.job;
  assert.equal(job.status, 'done');
  assert.equal(job.manuscript.fields.appeal, '<div><p>✔ 月給24万円〜</p></div>');
  assert.deepEqual(job.manuscript.issues, []);
  assert.equal(job.manuscript.model, 'claude-opus-5-5');
  const [push] = apis.line.pushes();
  assert.equal(push.to, 'Uadmin');
  assert.match(push.messages[0].text, /^原稿ができました（すまいる清須・児童指導員）。/);
  assert.match(push.messages[0].text, /https:\/\/liff\.line\.me\/2013274470-Admin001/);
  assert.equal((await getKarte(t.db))[0].facilities[0].jobs[0].latest_manuscript_id, job.manuscript.id);
  assert.equal((await admin('manuscript', { id: job.manuscript.id })).body.manuscript.fields.title, '訴求文タイトルの本文');

  // 受け取りは1回だけ（もう一度確かめても、二重に保存しない・知らせない）
  await t.db.query("UPDATE brain_jobs SET checked_at = now() - interval '1 minute'");
  await admin('job', { id: jobId }, { apis });
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM manuscripts'))[0].n, 1);
  assert.equal(apis.line.pushes().length, 1);
});

test('原稿をつくる：キーがなければ始めない。出せなければその場で伝え、頭脳でエラーなら記録してLINEで知らせる', async () => {
  const { j } = await seed();
  const noKey = await admin('generate', { jobPostingId: j.id }, { e: { ...env, ANTHROPIC_API_KEY: '' } });
  assert.equal(noKey.status, 503);
  assert.equal(noKey.body.message, ADMIN_TEXTS.noBrainKey);

  const rejected = await admin('generate', { jobPostingId: j.id }, { apis: fakeApis({ createStatus: 400 }) });
  assert.equal(rejected.status, 502);
  assert.match(rejected.body.message, /^原稿の依頼を出せませんでした（Claude APIのエラー: 400/);
  const [failedJob] = await t.db.query("SELECT status FROM brain_jobs ORDER BY id DESC LIMIT 1");
  assert.equal(failedJob.status, 'failed');

  const apis = fakeApis({ answer: () => ({ type: 'errored', error: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } }) });
  const res = await admin('generate', { jobPostingId: j.id }, { apis });
  const job = (await admin('job', { id: res.body.jobId }, { apis })).body.job;
  assert.equal(job.status, 'failed');
  assert.match(job.error, /overloaded_error/);
  assert.match(apis.line.pushes()[0].messages[0].text, /^原稿をつくれませんでした/);

  // 最大品質で上限に届いて切れたら、1段下げて1回だけつくり直す。それでも切れたら失敗
  const cut = { type: 'succeeded', message: { stop_reason: 'max_tokens', content: [{ type: 'text', text: '途中' }] } };
  const truncated = fakeApis({ answer: () => cut });
  const res2 = await admin('generate', { jobPostingId: j.id }, { apis: truncated });
  assert.equal((await admin('job', { id: res2.body.jobId }, { apis: truncated })).body.job.status, 'running');
  assert.deepEqual(truncated.claude.created().map((r) => r.params.output_config.effort), ['max', 'xhigh']);
  await t.db.query("UPDATE brain_jobs SET checked_at = now() - interval '1 minute'");
  assert.match((await admin('job', { id: res2.body.jobId }, { apis: truncated })).body.job.error, /max_tokens/);
  assert.equal(truncated.claude.created().length, 2, 'つくり直しは1回だけ');

  const noFallback = fakeApis({ answer: () => cut });
  const res3 = await admin('generate', { jobPostingId: j.id }, { apis: noFallback, e: { ...env, BRAIN_CREATIVE_FALLBACK_EFFORT: '' } });
  assert.match((await admin('job', { id: res3.body.jobId }, { apis: noFallback, e: { ...env, BRAIN_CREATIVE_FALLBACK_EFFORT: '' } })).body.job.error, /max_tokens/);
});

test('原稿をつくる：最大品質で切れても、1段下げたつくり直しでできたら、そのことを添えて知らせる', async () => {
  const { j } = await seed();
  const apis = fakeApis({ answer: (params) => (params.output_config.effort === 'max' ? { type: 'succeeded', message: { stop_reason: 'max_tokens', content: [] } } : succeeded(SAMPLE)) });
  const res = await admin('generate', { jobPostingId: j.id }, { apis });
  await admin('job', { id: res.body.jobId }, { apis });
  await t.db.query("UPDATE brain_jobs SET checked_at = now() - interval '1 minute'");
  const job = (await admin('job', { id: res.body.jobId }, { apis })).body.job;
  assert.equal(job.status, 'done');
  assert.match(apis.line.pushes()[0].messages[0].text, /1段下げた設定（xhigh）でつくり直しました/);
});

test('動いたまま25時間たった仕事は「時間切れ」として見せる。古い方式で止まったままの仕事は失敗にする', async () => {
  const { j } = await seed();
  const [row] = await t.db.query(`INSERT INTO brain_jobs (kind, job_posting_id, status, started_at, batch_id) VALUES ('manuscript.generate', $1, 'running', now(), 'msgbatch_x') RETURNING id`, [j.id]);
  assert.equal((await getBrainJob(t.db, row.id)).stale, false);
  assert.equal((await getBrainJob(t.db, row.id, { now: Date.now() + STALE_AFTER_MS + 1000 })).stale, true);
  const [old] = await t.db.query(`INSERT INTO brain_jobs (kind, job_posting_id, status, started_at) VALUES ('manuscript.generate', $1, 'running', now() - interval '11 minutes') RETURNING id`, [j.id]);
  await admin('job', { id: old.id });
  assert.equal((await getBrainJob(t.db, old.id)).status, 'failed');
});

test('カルテのページ：LIFFのIDと12項目の名前を渡す。設定がなければ準備中', async () => {
  const html = await handleLiffAdminPage(new Request('https://x/api/liff/admin'), { ...env, VERCEL_GIT_COMMIT_SHA: 'abcdef1234' }).text();
  assert.ok(html.includes('"liffId":"2013274470-Admin001"'));
  assert.ok(html.includes('"label":"訴求文タイトル"'));
  assert.ok(html.includes('<script src="/karte.js?v=abcdef1"></script>'));
  assert.equal(handleLiffAdminPage(new Request('https://x'), {}).status, 503);
});

test('管理者がLINEで「カルテ」と送ると、カルテのページのリンクが届く', async () => {
  const body = JSON.stringify({ events: [{ type: 'message', replyToken: 'rt', source: { type: 'user', userId: 'Uadmin' }, message: { type: 'text', text: 'カルテ' } }] });
  const sign = createHmac('sha256', env.LINE_CHANNEL_SECRET).update(body).digest('base64');
  const line = fakeLine();
  await handleWebhook(new Request('https://x/api/webhook', { method: 'POST', headers: { 'x-line-signature': sign }, body }), env, { fetch: line, db: t.db, log: () => {} });
  assert.match(line.replies()[0][0].text, /^カルテ（事業所・求人・原稿）\nhttps:\/\/liff\.line\.me\/2013274470-Admin001/);
});

test('運営のやること：反映待ち・新着表示のお願い・担当へ回した相談・先週の数字の入力待ちを並べ、カルテのページから済ませられる（会員に知らせる）', async () => {
  const { org, j } = await seed();
  await t.db.query("INSERT INTO line_users (line_user_id, display_name, organization_id, role) VALUES ('Uowner', '山田', $1, 'owner')", [org.id]);
  await t.db.query("INSERT INTO manuscripts (job_posting_id, fields, created_at) VALUES ($1, $2::jsonb, now() - interval '30 days')", [j.id, JSON.stringify({ title: 'いまのタイトル', duties: '仕事内容' })]);
  const [rev] = await t.db.query(
    "INSERT INTO revision_requests (organization_id, job_posting_id, field_key, reason, requested_by, chosen_by, status, chosen_text, chosen_at, origin) VALUES ($1, $2, 'title', 'weekly', 'system', 'Uowner', 'queued', '新しいタイトル', now(), 'weekly') RETURNING id",
    [org.id, j.id],
  );
  const [run] = await t.db.query(
    "INSERT INTO monthly_runs (organization_id, month, status, refresh_job_ids, refresh_answer, refresh_answered_by, refresh_answered_at) VALUES ($1, '2026-12-01', 'sent', $2::jsonb, 'ok', 'Uowner', now()) RETURNING id",
    [org.id, JSON.stringify([j.id])],
  );
  await t.db.query("INSERT INTO consult_messages (organization_id, line_user_id, role, content) VALUES ($1, 'Uowner', 'user', '時給を上げました')", [org.id]);
  await t.db.query("INSERT INTO consult_messages (organization_id, line_user_id, role, content, escalated) VALUES ($1, 'Uowner', 'assistant', '担当に確認して、このトークでお返事します。', true)", [org.id]);

  const { body } = await admin('karte');
  const tasks = body.tasks;
  assert.deepEqual(tasks.applies.map((a) => [a.org, a.job, a.field, a.text, a.chooser, a.fromReport]), [[`#${org.id} 社会福祉法人テスト会`, 'すまいる清須・児童指導員（正職員）', '訴求文タイトル', '新しいタイトル', '山田', true]]);
  assert.deepEqual(tasks.refreshes.map((r) => [r.field, r.jobs]), [['仕事内容', [{ label: 'すまいる清須・児童指導員（正職員）', change: '全角スペースを足す' }]]]);
  assert.deepEqual(tasks.escalations.map((c) => [c.member, c.question]), [['山田', '時給を上げました']]);
  assert.deepEqual(tasks.metricsMissing.map((m) => m.job), ['すまいる清須・児童指導員（正職員）'], '先週の数字がまだ');

  // ［反映しました］：反映済みにして会員に知らせ、やることから消える。2回目は済んでいると返す
  const applied = await admin('applied', { id: rev.id });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.tasks.applies.length, 0);
  assert.match(applied.apis.line.pushes().find((p) => p.to === 'Uowner').messages[0].text, /^ジョブメドレーの原稿に反映しました（すまいる清須・児童指導員（正職員）・訴求文タイトル）。/);
  const [latest] = await t.db.query('SELECT fields FROM manuscripts ORDER BY id DESC LIMIT 1');
  assert.equal(latest.fields.title, '新しいタイトル');
  const again = await admin('applied', { id: rev.id });
  assert.equal(again.status, 409);
  assert.equal(again.body.message, ADMIN_TEXTS.alreadyDone);

  // ［新着にしました］
  const refreshed = await admin('refreshed', { id: run.id });
  assert.equal(refreshed.body.tasks.refreshes.length, 0);
  assert.ok(refreshed.apis.line.pushes().some((p) => p.to === 'Uowner'));
  assert.equal((await t.db.query('SELECT refresh_remove FROM job_postings WHERE id = $1', [j.id]))[0].refresh_remove, true, '次の月は消す番');
  assert.equal((await admin('refreshed', { id: run.id })).status, 409);
});
