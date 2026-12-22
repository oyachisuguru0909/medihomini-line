// 週次レポート・毎月の配信（月報・見直し案・新着表示）・数字の入力を、入口から通しで確かめる。
// データベースはPGlite、LINE・Claude（バッチ）はにせもの。日付は now を渡して固定する。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook } from '../lib/webhook.js';
import { handleBrainCron } from '../lib/cron.js';
import { handleAdminApi } from '../lib/admin.js';
import { handleMemberApi } from '../lib/member-api.js';
import { checkBrainBatches } from '../lib/brain/queue.js';
import { runWeeklyReports, weeklyReportText } from '../lib/weekly.js';
import { runMonthly, checkMonthlyBundles, parseInsights, REFRESH_TEXTS } from '../lib/monthly.js';
import { judgeWeek, saveMetrics, MetricsError } from '../lib/metrics.js';
import { lastCompleteWeek, monthWeeks, prevMonth, weekRange, jstToday } from '../lib/weeks.js';
import { REVISION_TEXTS } from '../lib/revisions.js';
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
  LIFF_MYPAGE_ID: '2013274470-RJAHBIA3',
  LINE_LOGIN_CHANNEL_ID: '2013274470',
};

// 2027-01-18（月）10:00 日本時間 → 先週は 1/10〜1/16
const MONDAY = new Date('2027-01-18T01:00:00Z');
const WEDNESDAY = new Date('2027-01-20T01:00:00Z');
const WEEK = '2027-01-10';
// 2027-01-02（土）10:00 日本時間 → 先月（12月）の月報。12月に入る週は 11/29・12/6・12/13・12/20
const JAN2 = new Date('2027-01-02T01:00:00Z');
const JAN3 = new Date('2027-01-03T01:00:00Z');

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

const OPTIONS = '【見立て】\n閲覧はあるのに応募が2週続けて0件です。1月は4月入職を考え始める時期なので、入職時期の相談ができることを前に出します。\n\n【案1】\n4月入職OK。未経験から療育のプロへ\n\n【案2】\n入職日は相談できます。先輩とペアで始められます\n\n【案3】\n新年度からのスタートを応援します';
const INSIGHTS = `【総括】
12月の応募は6件で、前期の4件から増えました。閲覧も伸びています。一方で、保育士の求人は応募が0件のままです。

【課題1】保育士の応募が0件
閲覧は週20前後あるのに、応募がありません。

【課題2】スカウトの返信率
送信200通に対して返信は8件でした。

【課題3】年末の閲覧の落ち込み
12/20の週は閲覧が下がりました。

【目標1】1月は応募8件
4月入職OKをタイトルに出します。

【目標2】返信率を5%に
スカウトの作戦を見直します。

【目標3】新着表示を活かす
年明けすぐに新着表示をします。`;

const MANUSCRIPT = Object.fromEntries(FIELDS.map((f) => [f.key, f.key === 'appeal' ? '<div><p>✔ 月給24万円〜</p></div>' : `${f.label}の本文`]));

function apis({ answer, endedAfterChecks = 1 } = {}) {
  const claude = fakeBatches({
    answer: answer ?? ((params, id) => succeeded(id.startsWith('mon-') ? INSIGHTS : OPTIONS)),
    endedAfterChecks,
  });
  return routeFetch({ line: fakeLine({ profiles: { Uowner: '山田', Ustaff: '佐藤', Uadmin: '運営' } }), claude });
}

/** 契約（11月から会員）・事業所・求人2つ（原稿は11月につくった）・代表者と担当者 */
async function seed({ jobs = 2 } = {}) {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  await t.db.query("UPDATE organizations SET created_at = '2026-11-01T00:00:00Z' WHERE id = $1", [org.id]);
  await t.db.query("INSERT INTO line_users (line_user_id, display_name, organization_id, role) VALUES ('Uowner', '山田', $1, 'owner'), ('Ustaff', '佐藤', $1, 'staff')", [org.id]);
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス' });
  const list = [];
  for (const [jobType, employmentType] of [['児童指導員', '正職員'], ['保育士', 'パート・アルバイト']].slice(0, jobs)) {
    const j = await saveJobPosting(t.db, { facilityId: f.id, jobType, employmentType, status: 'active' });
    await t.db.query("INSERT INTO manuscripts (job_posting_id, fields, created_at) VALUES ($1, $2::jsonb, '2026-11-15T00:00:00Z')", [j.id, JSON.stringify(MANUSCRIPT)]);
    list.push(j);
  }
  return { org, f, jobs: list };
}

/** 数字を直接入れる（week → { views, applications, ... }） */
async function metric(jobId, week, values) {
  await t.db.query(
    `INSERT INTO job_metrics (job_posting_id, media, week_start, views, applications, scouts_sent, scout_replies)
     VALUES ($1, 'jobmedley', $2::date, $3, $4, $5, $6)`,
    [jobId, week, values.views ?? null, values.applications ?? null, values.scouts_sent ?? null, values.scout_replies ?? null],
  );
}

const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
const pb = (userId, data) => ({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId }, postback: { data } });

async function send(event, fetch) {
  const body = JSON.stringify({ events: [event] });
  const pending = [];
  const before = fetch.line.replies().length;
  const res = await handleWebhook(new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body }), env, {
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

const pushFn = (fetch) => async (to, messages) => {
  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, messages }),
  });
  if (!res.ok) throw new Error('push failed');
};
const opts = (fetch, now) => ({ now, env, push: pushFn(fetch), log: () => {}, fetchImpl: fetch, sleep: async () => {} });

// ───── 日付と判定 ─────

test('週と月の数え方：先週は日〜土、月報はその月の中で終わった週（月末をまたぐ週は次の月）', () => {
  assert.equal(lastCompleteWeek(MONDAY), WEEK);
  assert.equal(lastCompleteWeek(new Date('2027-01-17T03:00:00Z')), WEEK, '日曜は前の日に終わった週');
  assert.equal(weekRange(WEEK), '1/10〜1/16');
  assert.deepEqual(monthWeeks('2026-12'), ['2026-11-29', '2026-12-06', '2026-12-13', '2026-12-20']);
  assert.deepEqual(monthWeeks('2027-01'), ['2026-12-27', '2027-01-03', '2027-01-10', '2027-01-17', '2027-01-24']);
  assert.equal(prevMonth(JAN2), '2026-12');
  assert.equal(jstToday(new Date('2026-12-31T15:30:00Z')), '2027-01-01', '日本時間で日付を数える');
});

test('効果不良の判定：応募が2週続けて0件／直前4週の平均より3割以上落ちた。直す場所は落ちたところで決める', () => {
  const w = (d) => d;
  const base = { '2026-12-13': { views: 40, applications: 1 }, '2026-12-20': { views: 40, applications: 1 }, '2026-12-27': { views: 40, applications: 1 }, '2027-01-03': { views: 40, applications: 0 } };
  const zero = judgeWeek({ ...base, [WEEK]: { views: 42, applications: 0 } }, w(WEEK));
  assert.equal(zero.poor, true);
  assert.equal(zero.field, 'duties', '閲覧はあるのに応募が少ない → 仕事内容');
  assert.match(zero.reasons[0].text, /2週続けて0件/);
  const drop = judgeWeek({ ...base, [WEEK]: { views: 20, applications: 1 } }, WEEK);
  assert.equal(drop.field, 'title', '閲覧が落ちた → タイトル');
  assert.match(drop.reasons[0].text, /閲覧が直前4週の平均（40）より50%落ちました/);
  assert.equal(judgeWeek({ ...base, [WEEK]: { views: 29, applications: 1 } }, WEEK).poor, false, '3割に届かなければ順調');
  assert.equal(judgeWeek({ '2027-01-03': { views: 40, applications: 1 }, [WEEK]: { views: 10, applications: 1 } }, WEEK).poor, false, '4週そろうまでは落ち込みで判定しない');
  assert.equal(judgeWeek({}, WEEK), null);
});

test('数字の入力：日曜はじまりの終わった週だけ。0以上の整数。Airワークはオプションの契約だけ。同じ週は上書き', async () => {
  const { jobs: [j] } = await seed({ jobs: 1 });
  const save = (o) => saveMetrics(t.db, { jobPostingId: j.id, weekStart: WEEK, values: { views: '1,200', applications: '3' }, now: MONDAY, ...o });
  await assert.rejects(save({ weekStart: '2027-01-11' }), MetricsError);
  await assert.rejects(save({ weekStart: '2027-01-17' }), /まだ終わっていない週/);
  await assert.rejects(save({ values: { views: '-1' } }), /閲覧は0以上の整数/);
  await assert.rejects(save({ values: {} }), /1つも入っていません/);
  await assert.rejects(save({ media: 'airwork' }), /オプション/);
  const row = await save();
  assert.equal(row.views, 1200);
  assert.equal(row.week_start, WEEK);
  assert.equal(row.scouts_sent, null, '入れていない数字は空のまま（取れない数字）');
  await save({ values: { views: '5' } });
  const rows = await t.db.query('SELECT views, applications FROM job_metrics');
  assert.deepEqual(rows, [{ views: 5, applications: null }]);
});

// ───── 週次レポート ─────

test('週次レポート：月曜に数字がそろった契約へ、登録者全員に1回だけ送る。効果不良の求人は改善案を自動でつくって送る', async () => {
  const { jobs: [a, b] } = await seed();
  for (const [wk, va, aa, vb, ab] of [['2026-12-06', 40, 1, 20, 1], ['2026-12-13', 40, 1, 20, 1], ['2026-12-20', 40, 1, 20, 1], ['2027-01-03', 50, 1, 20, 0], [WEEK, 60, 2, 22, 0]]) {
    await metric(a.id, wk, { views: va, applications: aa, scouts_sent: 50, scout_replies: 3 });
    await metric(b.id, wk, { views: vb, applications: ab });
  }
  const fetch = apis({ endedAfterChecks: 1 });
  const r = await runWeeklyReports(t.db, opts(fetch, MONDAY));
  assert.deepEqual(r, { week: WEEK, sent: 1, waiting: 0 });
  const pushes = fetch.line.pushes();
  assert.deepEqual(pushes.map((p) => p.to), ['Uowner', 'Ustaff'], '登録者全員へ');
  const body = pushes[0].messages[0].text;
  assert.match(body, /^【週次レポート】1\/10〜1\/16/);
  assert.match(body, /ジョブメドレー\n閲覧 82（前週比 \+17%）\n応募 2（前週 1）\nスカウト 送信50・返信3/);
  assert.match(body, /求人ごと\n・すまいる清須・児童指導員（正職員）\n　閲覧 60（前週比 \+20%）・応募 2（前週 1）・スカウト 送信50・返信3/);
  assert.match(body, /判定：効果不良の求人が1件あります。\n・すまいる清須・保育士（パート・アルバイト）：応募が2週続けて0件です。「仕事内容」の改善案をつくって、このトークでお送りします。/);
  // 改善案（仕組みから）。会員の依頼の上限には数えない
  const [rev] = await t.db.query('SELECT * FROM revision_requests');
  assert.equal(rev.origin, 'weekly');
  assert.equal(rev.field_key, 'duties');
  assert.equal(rev.job_posting_id, b.id);
  assert.match(rev.context, /判定：効果不良（応募が2週続けて0件です）/);
  const prompt = fetch.claude.created()[0].params.messages[0].content;
  assert.match(prompt, new RegExp(`【いまの時期】${Number(jstToday().slice(5, 7))}月。`), '時期は案をつくるときの月');
  assert.match(prompt, /【数字と見立ての手がかり】/);
  assert.match(prompt, /【見立て】/);
  // もう一度動いても送らない
  assert.equal((await runWeeklyReports(t.db, opts(fetch, MONDAY))).sent, 0);
  assert.equal(fetch.line.pushes().length, 2);
  // 案ができたら、登録者全員に見立てつきで送る
  await checkBrainBatches(t.db, { env, fetchImpl: fetch, push: pushFn(fetch), log: () => {}, sleep: async () => {} });
  const proposals = fetch.line.pushes().slice(2);
  assert.deepEqual(proposals.map((p) => p.to), ['Uowner', 'Ustaff']);
  assert.match(proposals[0].messages[0].text, /^【改善案】すまいる清須・保育士（パート・アルバイト）\n「仕事内容」の改善案を3つつくりました。/);
  assert.match(proposals[0].messages[0].text, /（見立て）\n閲覧はあるのに応募が2週続けて0件です。/);
  assert.equal(proposals[0].messages[1].contents.contents.length, 3);
  // 会員が選んで反映 → 運営が［反映しました］→ 媒体で直した日が残る
  assert.match((await send(pb('Ustaff', `m=pick&r=${rev.id}&i=0`), fetch))[0].template.text, /案1で/);
  assert.equal((await send(pb('Ustaff', `m=apply&r=${rev.id}&i=0`), fetch))[0].text, REVISION_TEXTS.accepted);
  const notice = fetch.line.pushes().at(-1);
  assert.equal(notice.to, 'Uadmin');
  assert.match(notice.messages[0].text, /理由：効果不良の見直し）\n依頼：佐藤さん（仕組みからの改善案を選択）/);
  await send(pb('Uadmin', `m=applied&r=${rev.id}`), fetch);
  assert.deepEqual(fetch.line.pushes().at(-1), { to: 'Ustaff', messages: [{ type: 'text', text: REVISION_TEXTS.applied('すまいる清須・保育士（パート・アルバイト）', '仕事内容') }] });
  const [job] = await t.db.query('SELECT last_edited_at::text AS d FROM job_postings WHERE id = $1', [b.id]);
  assert.match(job.d, /^\d{4}-\d{2}-\d{2}$/);
});

test('週次レポート：数字がそろわないと月曜は待って運営に1回だけ知らせ、水曜になったら、ある分だけで送る', async () => {
  const { jobs: [a] } = await seed();
  await metric(a.id, WEEK, { views: 30, applications: 1 });
  const fetch = apis();
  assert.deepEqual(await runWeeklyReports(t.db, opts(fetch, MONDAY)), { week: WEEK, sent: 0, waiting: 1 });
  await runWeeklyReports(t.db, opts(fetch, MONDAY));
  const reminders = fetch.line.pushes();
  assert.equal(reminders.length, 1, 'お願いは1回だけ');
  assert.equal(reminders[0].to, 'Uadmin');
  assert.match(reminders[0].messages[0].text, /【数字の入力のお願い】1\/10〜1\/16[\s\S]*社会福祉法人テスト会（契約#1）：すまいる清須・保育士/);
  assert.equal((await runWeeklyReports(t.db, opts(fetch, WEDNESDAY))).sent, 1);
  const body = fetch.line.pushes().at(-1).messages[0].text;
  assert.match(body, /閲覧 30\n応募 1/);
  assert.match(body, /※次の求人は、数字を取れませんでした：すまいる清須・保育士（パート・アルバイト）/);
  assert.match(body, /判定：順調です/);
  assert.equal((await runWeeklyReports(t.db, { ...opts(fetch, new Date('2027-01-17T03:00:00Z')) })).sent, 0, '日曜は送らない');
});

test('週次レポートの文：新着表示の週と、修正した求人の翌週の差を判定に書き添える', () => {
  const jobs = [{ id: 1, facility_name: 'すまいる清須', job_type: '児童指導員', employment_type: '正職員' }];
  const metrics = { 1: { jobmedley: { [WEEK]: { views: 50, applications: 1 }, '2027-01-03': { views: 40, applications: 0 } }, airwork: {} } };
  const text = weeklyReportText({ week: WEEK, jobs, metrics, notes: ['新着表示の週のため、閲覧が増えています（すまいる清須・児童指導員（正職員））。'] });
  assert.match(text, /閲覧 50（前週比 \+25%）\n応募 1（前週 0）\n\n判定：順調です（効果不良の求人はありません）。\n・新着表示の週のため/);
  assert.doesNotMatch(text, /求人ごと/, '求人が1つなら内訳は出さない');
  assert.doesNotMatch(text, /スカウト/, '取れない数字は書かない');
});

test('カルテ：数字を保存して先週分がそろったら、週次レポートをすぐ送る。［週次レポートを送る］は送り直せる', async () => {
  const { org, jobs: [a, b] } = await seed();
  await metric(a.id, WEEK, { views: 30, applications: 1 });
  const fetch = apis();
  const call = async (action, payload) => {
    const res = await handleAdminApi(new Request(`${BASE}/api/app/admin`, { method: 'POST', body: JSON.stringify({ idToken: 'id-Uadmin', action, ...payload }) }), env, { db: t.db, fetch, log: () => {}, now: MONDAY });
    return res.json();
  };
  const karte = await call('karte', {});
  assert.equal(karte.options.lastWeek, WEEK);
  assert.equal(karte.orgs[0].facilities[0].jobs[0].metrics[0].views, 30);
  const saved = await call('saveMetrics', { metrics: { jobPostingId: b.id, weekStart: WEEK, values: { views: '12', applications: '0' } } });
  assert.equal(saved.ok, true);
  assert.equal(saved.weeklySent, 1);
  assert.deepEqual(fetch.line.pushes().map((p) => p.to), ['Uowner', 'Ustaff']);
  const bad = await call('saveMetrics', { metrics: { jobPostingId: b.id, weekStart: '2027-01-11', values: { views: '1' } } });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /日曜日/);
  const again = await call('sendWeekly', { organizationId: org.id });
  assert.equal(again.sent, 1);
  assert.equal(fetch.line.pushes().length, 4);
  // チェックリストと新着表示で変える欄
  const s = await call('saveOrgSettings', { settings: { organizationId: org.id, onboarding: { manuscript: true, voices: false }, refreshField: 'welcome' } });
  assert.equal(s.organization.refresh_field, 'welcome');
  assert.deepEqual(Object.keys(s.organization.onboarding), ['manuscript']);
  assert.equal((await call('saveOrgSettings', { settings: { organizationId: org.id, refreshField: 'holidays' } })).ok, false, '条件の欄は選べない');
});

// ───── 毎月の配信 ─────

async function monthlySeed() {
  const s = await seed();
  const [a, b] = s.jobs;
  for (const wk of ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22']) {
    await metric(a.id, wk, { views: 30, applications: 1, scouts_sent: 50, scout_replies: 2 });
    await metric(b.id, wk, { views: 20, applications: 0 });
  }
  for (const wk of ['2026-11-29', '2026-12-06', '2026-12-13', '2026-12-20']) {
    await metric(a.id, wk, { views: 40, applications: 2, scouts_sent: 50, scout_replies: 2 });
    await metric(b.id, wk, { views: 20, applications: 0 });
  }
  // 12/20の週の週次レポートは送ったことにする（毎月の配信だけを見る）
  await t.db.query("INSERT INTO weekly_reports (organization_id, week_start, status, sent_at) VALUES ($1, '2026-12-20', 'sent', now())", [s.org.id]);
  return s;
}

test('毎月の配信：最後の週の数字がそろったら作り始め、月報・見直し案・新着表示の案内を1回にまとめて送る', async () => {
  const { org, jobs: [a, b] } = await monthlySeed();
  await t.db.query("DELETE FROM job_metrics WHERE job_posting_id = $1 AND week_start = '2026-12-20'", [b.id]);
  const fetch = apis({ endedAfterChecks: 1 });
  assert.equal((await runMonthly(t.db, opts(fetch, JAN2))).started, 0, '最後の週の数字を3日まで待つ');
  await metric(b.id, '2026-12-20', { views: 18, applications: 0 });
  assert.deepEqual(await runMonthly(t.db, opts(fetch, JAN2)), { month: '2026-12', started: 1 });
  const [run] = await t.db.query('SELECT * FROM monthly_runs');
  assert.equal(run.report.label, '2026年12月');
  assert.equal(run.report.range, '11/29〜12/26');
  assert.equal(run.report.totals.applications, 8);
  assert.equal(run.report.prevTotals.applications, 4);
  const created = fetch.claude.created();
  assert.equal(created.length, 3, '月報1つ＋見直し案2つ');
  assert.match(created[0].params.messages[0].content, /【月報の期間】2026年12月（11\/29〜12\/26・4週）　前期：11\/1〜11\/28（4週）/);
  assert.match(created[0].params.messages[0].content, /【来月の時期】1月。1〜3月/);
  const reviews = await t.db.query('SELECT field_key, origin, job_posting_id FROM revision_requests ORDER BY id');
  assert.deepEqual(reviews, [
    { field_key: 'title', origin: 'monthly', job_posting_id: a.id },
    { field_key: 'duties', origin: 'monthly', job_posting_id: b.id },
  ], '効果不良（2週続けて0件）は仕事内容、ほかは時期に合わせてタイトル');
  // まだできていないうちは送らない
  assert.equal((await checkMonthlyBundles(t.db, { env, push: pushFn(fetch), log: () => {} })).sent, 0);
  assert.equal(fetch.line.pushes().length, 0);
  // 定期実行：バッチを受け取り（見直し案は個別に送らない）、そろったらまとめて送る
  const res = await handleBrainCron(new Request(`${BASE}/api/cron/brain`), env, { db: t.db, fetch, log: () => {}, now: JAN2, sleep: async () => {} });
  const body = await res.json();
  assert.equal(body.finished, 3);
  assert.equal(body.bundles.sent, 1);
  const pushes = fetch.line.pushes().filter((p) => !/^【毎朝の点検】/.test(p.messages[0].text ?? ''));
  assert.deepEqual(pushes.map((p) => p.to), ['Uowner', 'Ustaff'], '1人1回の配信');
  assert.equal(body.health.sent, true, '毎朝の点検も同じ定期実行で動く（テストの環境変数が足りないので知らせる）');
  const [report, intro, carousel, ask] = pushes[0].messages;
  assert.equal(report.altText, '【2026年12月の月報】応募 8件（前期 4件）');
  assert.equal(report.contents.footer.contents[0].action.uri, `https://liff.line.me/${env.LIFF_MYPAGE_ID}?report=${run.id}`);
  assert.match(report.contents.body.contents.at(-1).text, /^12月の応募は6件/);
  assert.match(intro.text, /^【今月の見直し案】/);
  assert.equal(carousel.contents.contents.length, 2);
  const revIds = (await t.db.query('SELECT id FROM revision_requests ORDER BY id')).map((r) => r.id);
  assert.equal(carousel.contents.contents[0].footer.contents[0].action.data, `m=pick&r=${revIds[0]}&i=0`);
  assert.equal(carousel.contents.contents[0].footer.contents[1].action.data, `m=more&r=${revIds[0]}`);
  assert.equal(ask.contents.footer.contents[0].action.data, `m=refresh&run=${run.id}&a=ok`);
  assert.deepEqual(ask.contents.body.contents.slice(2, 4).map((c) => c.text), ['・すまいる清須・児童指導員（正職員）', '・すまいる清須・保育士（パート・アルバイト）']);
  const [after] = await t.db.query('SELECT status, insights, refresh_job_ids FROM monthly_runs');
  assert.equal(after.status, 'sent');
  assert.equal(after.insights.issues[0].title, '保育士の応募が0件');
  assert.deepEqual(after.refresh_job_ids, [a.id, b.id]);
  // ［ほかの案も見る］で3つとも見られる
  const more = await send(pb('Uowner', `m=more&r=${revIds[0]}`), fetch);
  assert.match(more[0].text, /訴求文タイトルの改善案が3つできました/);
  assert.equal(more[1].contents.contents.length, 3);
  // もう一度動いても、つくらない・送らない
  await handleBrainCron(new Request(`${BASE}/api/cron/brain`), env, { db: t.db, fetch, log: () => {}, now: JAN3, sleep: async () => {} });
  assert.equal(fetch.line.pushes().filter((p) => !/^【毎朝の点検】/.test(p.messages[0].text ?? '')).length, 2);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM monthly_runs'))[0].n, 1);
  void org;
});

test('新着表示：［新着にする］は最初の1回だけ。見直しを反映待ちの求人は外して運営に頼み、［新着にしました］で記録して知らせる', async () => {
  const { jobs: [a, b] } = await monthlySeed();
  const fetch = apis();
  await runMonthly(t.db, opts(fetch, JAN2));
  await handleBrainCron(new Request(`${BASE}/api/cron/brain`), env, { db: t.db, fetch, log: () => {}, now: JAN2, sleep: async () => {} });
  const [run] = await t.db.query('SELECT id FROM monthly_runs');
  const [revA] = await t.db.query('SELECT id FROM revision_requests WHERE job_posting_id = $1', [a.id]);
  // 児童指導員は見直し案を選んで反映待ちにする（それで新着になるので、新着表示から外す）
  await send(pb('Uowner', `m=apply&r=${revA.id}&i=0`), fetch);
  const ok = await send(pb('Uowner', `m=refresh&run=${run.id}&a=ok`), fetch);
  assert.equal(ok[0].text, REFRESH_TEXTS.accepted);
  const notice = fetch.line.pushes().at(-1);
  assert.equal(notice.to, 'Uadmin');
  assert.match(notice.messages[0].text, /【新着表示のお願い】社会福祉法人テスト会（契約#1）\nジョブメドレーの管理画面で、次の求人の「仕事内容」の文末を1文字だけ変えて保存してください/);
  assert.match(notice.messages[0].text, /・すまいる清須・保育士（パート・アルバイト）：全角スペースを足す$/);
  assert.doesNotMatch(notice.messages[0].text, /児童指導員/);
  assert.equal((await send(pb('Ustaff', `m=refresh&run=${run.id}&a=skip`), fetch))[0].text, REFRESH_TEXTS.alreadyOk, '2人目の押し直しは受け付けない');
  assert.equal(await send(pb('Ustaff', `m=refreshed&run=${run.id}`), fetch), null, '［新着にしました］は運営だけ');
  const done = await send(pb('Uadmin', `m=refreshed&run=${run.id}`), fetch);
  assert.equal(done[0].text, REFRESH_TEXTS.adminDone(1));
  assert.deepEqual(fetch.line.pushes().at(-1), { to: 'Uowner', messages: [{ type: 'text', text: REFRESH_TEXTS.done(1) }] });
  const jobs = await t.db.query('SELECT id, refreshed_at IS NOT NULL AS refreshed, refresh_remove FROM job_postings ORDER BY id');
  assert.deepEqual(jobs, [{ id: a.id, refreshed: false, refresh_remove: false }, { id: b.id, refreshed: true, refresh_remove: true }], '次は「消す」');
  assert.equal((await send(pb('Uadmin', `m=refreshed&run=${run.id}`), fetch))[0].text, REFRESH_TEXTS.adminAlready);
});

test('新着表示：［今月はしない］はそのまま承る。今月はじめた契約・数字のない月は、月報なしで見直し案と案内だけ', async () => {
  const { org } = await seed({ jobs: 1 });
  const fetch = apis();
  // 数字がない → 月報は出さず、見直し案と新着の案内だけ
  await runMonthly(t.db, opts(fetch, JAN3));
  const [run] = await t.db.query('SELECT id, insights_error FROM monthly_runs');
  assert.equal(run.insights_error, '数字がありません');
  await handleBrainCron(new Request(`${BASE}/api/cron/brain`), env, { db: t.db, fetch, log: () => {}, now: JAN3, sleep: async () => {} });
  const msgs = fetch.line.pushes()[0].messages;
  assert.deepEqual(msgs.map((m) => m.type), ['text', 'flex', 'flex'], '見直し案と新着の案内');
  assert.equal((await send(pb('Ustaff', `m=refresh&run=${run.id}&a=skip`), fetch))[0].text, REFRESH_TEXTS.skipped);
  assert.equal((await send(pb('Uowner', `m=refresh&run=${run.id}&a=ok`), fetch))[0].text, REFRESH_TEXTS.alreadySkip);
  // 今月はじめた契約は、来月から
  await t.db.query("UPDATE organizations SET created_at = '2027-01-01T03:00:00Z' WHERE id = $1", [org.id]);
  await t.db.query('DELETE FROM monthly_runs');
  assert.equal((await runMonthly(t.db, opts(fetch, JAN3))).started, 0);
});

test('月報の答えの読み取り：総括・課題3つ・目標3つがそろわなければ失敗にする', () => {
  const r = parseInsights(INSIGHTS);
  assert.match(r.summary, /^12月の応募は6件/);
  assert.deepEqual(r.goals.map((g) => g.title), ['1月は応募8件', '返信率を5%に', '新着表示を活かす']);
  assert.equal(r.issues[1].body, '送信200通に対して返信は8件でした。');
  assert.throws(() => parseInsights('【総括】\nよい月でした。\n【課題1】a\nb'), /月報の形/);
});

test('会員ページ：送った月報と先週の数字が見られる（ほかの契約の月報は見えない）', async () => {
  const { jobs: [a] } = await monthlySeed();
  const fetch = apis();
  await runMonthly(t.db, opts(fetch, JAN2));
  await handleBrainCron(new Request(`${BASE}/api/cron/brain`), env, { db: t.db, fetch, log: () => {}, now: JAN2, sleep: async () => {} });
  const [run] = await t.db.query('SELECT id FROM monthly_runs');
  const call = async (userId, action, payload = {}) => {
    const res = await handleMemberApi(new Request(`${BASE}/api/app/member`, { method: 'POST', body: JSON.stringify({ idToken: `id-${userId}`, action, ...payload }) }), env, { db: t.db, fetch, log: () => {} });
    return res.json();
  };
  const home = await call('Ustaff', 'home');
  assert.deepEqual(home.reports, [{ id: run.id, label: '2026年12月' }]);
  assert.deepEqual(home.jobs.find((j) => j.id === a.id).latest, { week: '2026-12-20', range: '12/20〜12/26', views: 40, applications: 2, scoutsSent: 50, scoutReplies: 2 });
  const report = await call('Ustaff', 'report', { id: run.id });
  assert.equal(report.report.label, '2026年12月');
  assert.equal(report.report.insights.goals.length, 3);
  assert.equal(report.report.orgName, undefined);
  // ほかの契約の人
  const other = await createOrganization(t.db, '別の法人');
  await t.db.query("INSERT INTO line_users (line_user_id, organization_id, role) VALUES ('Uother', $1, 'owner')", [other.id]);
  const denied = await call('Uother', 'report', { id: run.id });
  assert.equal(denied.ok, false);
});
