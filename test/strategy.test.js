// 毎月のスカウトの作戦（指示書16章）：毎月の配信に入れて会員に見せ、［この作戦で送る］（LINEか会員ページ）で選ばれたら使う。
// 選ばれるまでは使わない（指示書3章：会員の確認なしにスカウトの作戦を変えない）。週次レポートで返事待ちを知らせる。
// 会員の依頼でスカウトの欄が変わったら外す。新しい作戦が届いたら古いほうは選べない。スカウト文づくりは、選ばれた作戦を見る。
// データベースはPGlite、LINE・Claude（バッチとふつうのMessages API）はにせもの。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook } from '../lib/webhook.js';
import { handleBrainCron } from '../lib/cron.js';
import { runMonthly, checkMonthlyBundles } from '../lib/monthly.js';
import { parseStrategy, strategyText, strategyParams, STRATEGY_TEXTS } from '../lib/strategy.js';
import { runWeeklyReports } from '../lib/weekly.js';
import { handleMemberApi } from '../lib/member-api.js';
import { writeScout } from '../lib/scouts.js';
import { completeRevision } from '../lib/revisions.js';
import { createOrganization } from '../lib/store.js';
import { saveFacility, saveJobPosting, getKarte } from '../lib/karte.js';
import { FIELDS } from '../lib/brain/manuscript.js';
import { createTestDb, fakeLine, fakeBatches, succeeded, routeFetch } from './helpers.js';

const SECRET = 'line-secret';
const BASE = 'https://medihomini-line.vercel.app';
const env = { LINE_CHANNEL_SECRET: SECRET, LINE_CHANNEL_ACCESS_TOKEN: 'line-token', ADMIN_LINE_USER_IDS: 'Uadmin', ANTHROPIC_API_KEY: 'sk-ant-test', LIFF_MYPAGE_ID: '2013274470-RJAHBIA3' };
// 2027-01-02（土）10:00 日本時間 → 12月の月報と、1月の作戦
const JAN2 = new Date('2027-01-02T01:00:00Z');

const STRATEGY = `【ねらい】
1月は4月入職を考え始める時期で、12月は返信が少なかったため、入職時期の相談と少人数の安心感を前に出します。
【推すポイント】
1. 4月入職の相談ができる
2. 少人数で1人ずつ向き合える療育
3. 土日祝休みで年間休日120日
【切り口】
・経験者：保育や療育の経験を、少人数でじっくり活かせること
・ブランクあり：先輩とペアで始められ、入職日も相談できること`;
const OPTIONS = '【見立て】\n時期に合わせて見直します。\n\n【案1】\n4月入職OK。少人数の療育\n\n【案2】\n入職日は相談できます\n\n【案3】\n新年度からのスタートを応援します';
const INSIGHTS = `【総括】
12月の応募は2件でした。

【課題1】応募が少ない
閲覧に対して応募が少ないです。

【課題2】スカウトの返信
送信50通に対して返信は1件でした。

【課題3】年末の落ち込み
12/20の週は閲覧が下がりました。

【目標1】1月は応募4件
4月入職OKを出します。

【目標2】返信を3件に
作戦を見直します。

【目標3】新着表示を活かす
年明けに新着表示をします。`;

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

const MANUSCRIPT = Object.fromEntries(FIELDS.map((f) => [f.key, f.key === 'appeal' ? '<div><p>✔ 少人数の療育</p></div>' : `${f.label}の本文`]));

async function seed({ scoutPlan = '推すこと：少人数・土日休み\n送る相手：保育士か児童指導員任用資格のある方（ブランク可）、清須市から30分以内' } = {}) {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  await t.db.query("UPDATE organizations SET created_at = '2026-11-01T00:00:00Z' WHERE id = $1", [org.id]);
  await t.db.query("INSERT INTO line_users (line_user_id, display_name, organization_id, role) VALUES ('Uowner', '山田', $1, 'owner'), ('Ustaff', '佐藤', $1, 'staff')", [org.id]);
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス', prefecture: '愛知県', city: '清須市' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', status: 'active', scoutPlan });
  const k = await saveJobPosting(t.db, { facilityId: f.id, jobType: '保育士', employmentType: 'パート・アルバイト', status: 'active' }); // スカウトの欄なし → 作戦はつくらない
  for (const job of [j, k]) {
    await t.db.query("INSERT INTO manuscripts (job_posting_id, fields, created_at) VALUES ($1, $2::jsonb, '2026-11-15T00:00:00Z')", [job.id, JSON.stringify(MANUSCRIPT)]);
    for (const [week, sent, replies] of [['2026-11-29', 12, 0], ['2026-12-06', 13, 1], ['2026-12-13', 12, 0], ['2026-12-20', 13, 0]]) {
      await t.db.query(
        "INSERT INTO job_metrics (job_posting_id, media, week_start, views, applications, scouts_sent, scout_replies) VALUES ($1, 'jobmedley', $2::date, 20, 1, $3, $4)",
        [job.id, week, sent, replies],
      );
    }
  }
  return { org, f, j, k };
}

function apis(stg = () => succeeded(STRATEGY)) {
  const claude = fakeBatches({ answer: (params, id) => (id.startsWith('stg-') ? stg(params) : succeeded(id.startsWith('mon-') ? INSIGHTS : OPTIONS)) });
  return routeFetch({ line: fakeLine({ profiles: { Uowner: '山田', Ustaff: '佐藤', Uadmin: '運営' } }), claude });
}

const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
const pb = (userId, data) => ({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId }, postback: { data } });
async function send(event, fetch) {
  const body = JSON.stringify({ events: [event] });
  const pending = [];
  const before = fetch.line.replies().length;
  const res = await handleWebhook(new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body }), env, {
    fetch, db: t.db, log: () => {}, waitUntil: (p) => pending.push(p), sleep: async () => {},
  });
  assert.equal(res.status, 200);
  await Promise.all(pending);
  const replies = fetch.line.replies();
  return replies.length > before ? replies[replies.length - 1] : null;
}
const pushFn = (fetch) => async (to, messages) => {
  const res = await fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, messages }) });
  if (!res.ok) throw new Error('push failed');
};
// 毎月の配信だけ（同じ定期実行で動く週次レポートと毎朝の点検は除く）
const bundlePushes = (fetch) => fetch.line.pushes().filter((p) => !/^【(毎朝の点検|週次レポート)】/.test(p.messages[0].text ?? ''));

test('作戦の答えの読み取りと、頭脳への依頼（Opusの最大品質・送る相手の条件と先月の数字を渡す）', () => {
  const st = parseStrategy(STRATEGY);
  assert.match(st.aim, /^1月は4月入職/);
  assert.deepEqual(st.points, ['4月入職の相談ができる', '少人数で1人ずつ向き合える療育', '土日祝休みで年間休日120日']);
  assert.deepEqual(st.angles.map((a) => a.layer), ['経験者', 'ブランクあり']);
  assert.match(strategyText(st), /^推すポイント：\n1\. 4月入職の相談ができる/);
  assert.deepEqual(parseStrategy('すみません').points, []);

  const p = strategyParams({
    input: { facilityName: 'すまいる清須', jobType: '児童指導員', otherTitles: ['ほかの求人'] },
    manuscript: '■ 訴求文タイトル\nタイトル',
    scoutPlan: '送る相手：保育士',
    previous: st,
    metricsText: '12/20〜12/26：スカウト 送信13・返信0',
    angleMix: '経験者 10通',
    month: '2027-01',
  });
  assert.equal(p.model, 'claude-opus-5-5');
  assert.equal(p.effort, 'max');
  assert.equal(p.system[0].cache_control.type, 'ephemeral');
  const c = p.messages[0].content;
  assert.match(c, /【対象の月】2027年1月（1月。/);
  assert.match(c, /送る相手：保育士/);
  assert.match(c, /【先月の作戦】\n推すポイント：/);
  assert.match(c, /スカウト 送信13・返信0/);
  assert.match(c, /経験者 10通/);
  assert.doesNotMatch(c, /新規作成してください|ほかの求人/);
});

test('毎月の配信に作戦を入れる：スカウトの欄がある求人だけ。［この作戦で送る］で使い、スカウト文づくりが見る', async () => {
  const { org, j, k } = await seed();
  const fetch = apis();
  assert.deepEqual(await runMonthly(t.db, { now: JAN2, env, log: () => {}, fetchImpl: fetch, sleep: async () => {} }), { month: '2026-12', started: 1 });
  const created = fetch.claude.created();
  const stg = created.filter((r) => r.custom_id.startsWith('stg-'));
  assert.equal(stg.length, 1, 'スカウトの欄がない求人にはつくらない');
  assert.equal(stg[0].params.model, 'claude-opus-5-5');
  assert.match(stg[0].params.messages[0].content, /送る相手：保育士か児童指導員任用資格/);
  assert.match(stg[0].params.messages[0].content, /スカウト 送信13・返信0/);
  const [row] = await t.db.query('SELECT * FROM scout_strategies');
  assert.equal(row.job_posting_id, j.id);
  assert.equal(row.status, 'proposing');

  // まだ作戦ができていないうちは、配信を送らない
  const res = await handleBrainCron(new Request(`${BASE}/api/cron/brain`), env, { db: t.db, fetch, log: () => {}, now: JAN2, sleep: async () => {} });
  const body = await res.json();
  assert.equal(body.bundles.sent, 1);
  const pushes = bundlePushes(fetch);
  assert.deepEqual(pushes.map((p) => p.to), ['Uowner', 'Ustaff']);
  const messages = pushes[0].messages;
  assert.equal(messages.length, 5, '月報・見直し案（説明とカード）・作戦・新着表示＝LINEの1回の上限');
  const card = messages[3];
  assert.equal(card.altText, '今月のスカウトの作戦（1件）');
  const bubble = card.contents.contents[0];
  assert.equal(bubble.header.contents[1].text, 'すまいる清須・児童指導員（正職員）');
  assert.ok(bubble.body.contents.some((c) => c.text === '1. 4月入職の相談ができる'));
  assert.ok(bubble.body.contents.some((c) => c.text === STRATEGY_TEXTS.note));
  assert.equal(bubble.footer.contents[0].action.data, `m=stg&s=${row.id}`);
  assert.equal(bubble.footer.contents[1].action.data, `m=fix&j=${j.id}`, '［直す］は見直しの依頼の入口');
  const [shown] = await t.db.query('SELECT status, shown_at, strategy FROM scout_strategies');
  assert.equal(shown.status, 'proposed');
  assert.ok(shown.shown_at);
  assert.equal(shown.strategy.points.length, 3);

  // ［直す］：その求人の依頼の受付になる（回数は、頼んだときに数える）
  const fix = await send(pb('Ustaff', `m=fix&j=${j.id}`), fetch);
  assert.match(JSON.stringify(fix), /児童指導員/);
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM request_drafts'))[0].n, 1);

  // ［この作戦で送る］：回数に数えず、使うことにする。2回目は「なっています」
  const ok = await send(pb('Uowner', `m=stg&s=${row.id}`), fetch);
  assert.equal(ok[0].text, STRATEGY_TEXTS.adopted('すまいる清須・児童指導員（正職員）'));
  const again = await send(pb('Ustaff', `m=stg&s=${row.id}`), fetch);
  assert.equal(again[0].text, STRATEGY_TEXTS.already);
  const [adopted] = await t.db.query('SELECT status, adopted_by FROM scout_strategies');
  assert.deepEqual(adopted, { status: 'adopted', adopted_by: 'Uowner' });

  // カルテのページに出る
  const karte = (await getKarte(t.db)).find((o) => o.id === org.id);
  const jobs = karte.facilities[0].jobs;
  assert.equal(jobs.find((x) => x.id === j.id).strategy.current.id, row.id);
  assert.equal(jobs.find((x) => x.id === j.id).strategy.pending, null);
  assert.equal(jobs.find((x) => x.id === k.id).strategy, null);

  // スカウト文づくりは、使うことになった作戦を見る
  const calls = [];
  const messagesApi = async (url, init) => {
    const b = JSON.parse(init.body);
    calls.push(b);
    return new Response(JSON.stringify({ model: b.model, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'text', text: '【切り口】\n経験者\n【件名】\n4月から少人数の療育へ\n【本文】\n保育の経験がある方にぜひ知ってほしくて。\n少人数でじっくり。\n✓ 土日祝休み\n✓ 4月入職OK\n見学や面談だけでも大丈夫です。お電話・メッセージでのご質問もどうぞ。' }] }));
  };
  const s = await writeScout(t.db, { jobPostingId: j.id, profile: '保有資格：保育士\n経験：保育園で5年\n希望：土日休み', env, fetchImpl: messagesApi });
  assert.equal(s.title, '4月から少人数の療育へ');
  assert.match(calls[0].messages[0].content, /【会員が選んだ作戦】\n推すポイント：\n1\. 4月入職の相談ができる/);
});

test('選ばれるまでは使わない：週次レポートで知らせ、会員ページから選べる。新しい作戦が届いたら古いほうは選べない。スカウトの欄が変わったら外す', async () => {
  const { org, j } = await seed();
  const fetch = apis();
  await runMonthly(t.db, { now: JAN2, env, log: () => {}, fetchImpl: fetch, sleep: async () => {} });
  await handleBrainCron(new Request(`${BASE}/api/cron/brain`), env, { db: t.db, fetch, log: () => {}, now: JAN2, sleep: async () => {} });
  const [row] = await t.db.query('SELECT * FROM scout_strategies');
  assert.equal(row.status, 'proposed');
  assert.ok(row.shown_at);

  // 選ばれていない案は、スカウト文づくりに使わない（カルテのスカウトの欄だけ）
  const calls = [];
  const messagesApi = async (url, init) => {
    const b = JSON.parse(init.body);
    calls.push(b);
    return new Response(JSON.stringify({ model: b.model, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'text', text: '【切り口】\n経験者\n【件名】\n少人数の療育へ\n【本文】\n保育の経験がある方にぜひ知ってほしくて。\n✓ 土日祝休み\n✓ 少人数\n見学や面談だけでも大丈夫です。お電話・メッセージでのご質問もどうぞ。' }] }));
  };
  await writeScout(t.db, { jobPostingId: j.id, profile: '保有資格：保育士\n経験：保育園で5年\n希望：土日休み', env, fetchImpl: messagesApi });
  assert.match(calls[0].messages[0].content, /【会員が選んだ作戦】\nなし/);
  assert.match(calls[0].messages[0].content, /推すこと：少人数・土日休み/);

  // 週次レポートで、返事待ちを知らせる（毎週。選ばれたら出ない）
  const weekly = await runWeeklyReports(t.db, { now: JAN2, env, push: pushFn(fetch), log: () => {}, fetchImpl: fetch, sleep: async () => {}, organizationId: org.id, force: true });
  assert.equal(weekly.sent, 1);
  const report = fetch.line.pushes().filter((p) => /^【週次レポート】/.test(p.messages[0].text ?? '')).pop();
  assert.match(report.messages[0].text, /今月のスカウトの作戦が、まだ選ばれていません（すまいる清須・児童指導員（正職員））/);

  // 会員ページ：案と［この作戦で送る］→ 選ぶと「いま使っている作戦」になる（回数は使わない）
  const memberCall = async (payload) => {
    const res = await handleMemberApi(new Request(`${BASE}/api/app/member`, { method: 'POST', body: JSON.stringify({ idToken: 'id-Ustaff', ...payload }) }), { ...env, LIFF_ID: '2013274470-Lk9GuVNi' }, { db: t.db, fetch, log: () => {} });
    return { status: res.status, body: await res.json() };
  };
  const home = await memberCall({ action: 'home' });
  const mine = home.body.jobs.find((x) => x.id === j.id);
  assert.equal(mine.strategy.pending.id, row.id);
  assert.deepEqual(mine.strategy.pending.points, ['4月入職の相談ができる', '少人数で1人ずつ向き合える療育', '土日祝休みで年間休日120日']);
  assert.equal(mine.strategy.current, null);
  assert.equal(home.body.jobs.find((x) => x.id !== j.id).strategy, null);
  const usedBefore = home.body.revisionLimit.used;
  const ok = await memberCall({ action: 'strategy', id: row.id });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.message, STRATEGY_TEXTS.adopted('すまいる清須・児童指導員（正職員）'));
  const again = await memberCall({ action: 'strategy', id: row.id });
  assert.equal(again.status, 409);
  assert.equal(again.body.message, STRATEGY_TEXTS.already);
  const after = (await memberCall({ action: 'home' })).body;
  assert.equal(after.jobs.find((x) => x.id === j.id).strategy.current.id, row.id);
  assert.equal(after.jobs.find((x) => x.id === j.id).strategy.pending, null);
  assert.equal(after.revisionLimit.used, usedBefore, '作戦を選んでも、見直しの回数は使わない');
  const [adopted] = await t.db.query('SELECT status, adopted_by FROM scout_strategies');
  assert.deepEqual(adopted, { status: 'adopted', adopted_by: 'Ustaff' });

  // 次の月の作戦が届いたら、前の月の案のボタンは使えない
  const [next] = await t.db.query(
    `INSERT INTO scout_strategies (organization_id, job_posting_id, status, strategy, shown_at) VALUES ($1, $2, 'proposed', $3::jsonb, now()) RETURNING id`,
    [org.id, j.id, JSON.stringify({ aim: '', points: ['新年度のスタートを応援', '少人数', '土日祝休み'], angles: [{ layer: '経験者', text: '経験を活かせる' }] })],
  );
  const [newer] = await t.db.query(
    `INSERT INTO scout_strategies (organization_id, job_posting_id, status, strategy, shown_at) VALUES ($1, $2, 'proposed', $3::jsonb, now()) RETURNING id`,
    [org.id, j.id, JSON.stringify({ aim: '', points: ['a', 'b'], angles: [{ layer: '経験者', text: 'c' }] })],
  );
  const stale = await send(pb('Uowner', `m=stg&s=${next.id}`), fetch);
  assert.equal(stale[0].text, STRATEGY_TEXTS.superseded, '後から届いた案があれば、前の案は選べない');
  await t.db.query('DELETE FROM scout_strategies WHERE id = $1', [newer.id]);
  const fresh = await send(pb('Uowner', `m=stg&s=${next.id}`), fetch);
  assert.equal(fresh[0].text, STRATEGY_TEXTS.adopted('すまいる清須・児童指導員（正職員）'));

  // 会員の依頼で、スカウトの作戦と送る相手が変わった（運営が［反映しました］）→ その求人の作戦は外す
  const [rev] = await t.db.query(
    `INSERT INTO revision_requests (organization_id, job_posting_id, field_key, reason, requested_by, status, options, chosen_index, chosen_text, chosen_by, chosen_at)
     VALUES ($1, $2, 'scout', 'request', 'Uowner', 'queued', $3::jsonb, 0, '送る相手：保育士（経験3年以上）', 'Uowner', now()) RETURNING id`,
    [org.id, j.id, JSON.stringify(['送る相手：保育士（経験3年以上）'])],
  );
  assert.ok(await completeRevision(t.db, { revisionId: rev.id, adminId: 'Uadmin', log: () => {} }));
  const statuses = (await t.db.query('SELECT status FROM scout_strategies ORDER BY id')).map((r) => r.status);
  assert.deepEqual(statuses, ['dropped', 'dropped']);
  const [job] = await t.db.query('SELECT scout_plan FROM job_postings WHERE id = $1', [j.id]);
  assert.equal(job.scout_plan, '送る相手：保育士（経験3年以上）');
  const late = await send(pb('Uowner', `m=stg&s=${row.id}`), fetch);
  assert.equal(late[0].text, STRATEGY_TEXTS.dropped);
});

test('つくれなかった作戦は見せない（月報などはそのまま送る）', async () => {
  await seed();
  const bad = apis(() => succeeded('すみません、つくれませんでした'));
  await runMonthly(t.db, { now: JAN2, env, log: () => {}, fetchImpl: bad, sleep: async () => {} });
  await handleBrainCron(new Request(`${BASE}/api/cron/brain`), env, { db: t.db, fetch: bad, log: () => {}, now: JAN2, sleep: async () => {} });
  const [failed] = await t.db.query('SELECT status, error FROM scout_strategies');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /作戦の形になっていません/);
  const sentMessages = bundlePushes(bad)[0].messages;
  assert.equal(sentMessages.length, 4);
  assert.ok(!sentMessages.some((m) => /スカウトの作戦/.test(m.altText ?? '')));
  assert.equal((await checkMonthlyBundles(t.db, { env, push: pushFn(bad), log: () => {} })).sent, 0);
});
