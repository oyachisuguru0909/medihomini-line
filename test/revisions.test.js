// 会員の［ジョブメドレー管理］（見直しの依頼：文でまとめて／おまかせ → 項目ごとの案 → 選んで反映）・カードの変更・支払いのお知らせ・定期実行を、入口から通しで確かめる。
// データベースはPGlite、LINE・Claude（バッチ）・Stripeはにせもの。
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook } from '../lib/webhook.js';
import { handleCard, CARD_TEXTS } from '../lib/card.js';
import { handleStripeWebhook } from '../lib/stripe-webhook.js';
import { handleBrainCron } from '../lib/cron.js';
import { REVISION_TEXTS, keepValidOptions, memberRevisionsUsed } from '../lib/revisions.js';
import { REQUEST_TEXTS } from '../lib/requests.js';
import { TEXTS } from '../lib/handler.js';
import { FIELDS, AUTO_INSTRUCTION } from '../lib/brain/manuscript.js';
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
  STRIPE_SECRET_KEY: 'sk_test_x',
  STRIPE_WEBHOOK_SECRET: 'whsec_test',
};

let t;
before(async () => {
  t = await createTestDb();
});
beforeEach(() => t.reset());

const OPTIONS = '【案1】\n未経験から療育のプロへ。先輩とペアで始められます\n\n【案2】\n子どもの「できた」を一緒に喜べる仕事です\n\n【案3】\n年間休日115日。運動療育に力を入れる放課後デイ';
const MANUSCRIPT = Object.fromEntries(FIELDS.map((f) => [f.key, f.key === 'appeal' ? '<div><p>✔ 月給24万円〜</p></div>' : `${f.label}の本文`]));

function apis({ answer = () => succeeded(OPTIONS), endedAfterChecks = 1, stripe } = {}) {
  return routeFetch({ line: fakeLine({ profiles: { Uowner: '山田', Ustaff: '佐藤' } }), claude: fakeBatches({ answer, endedAfterChecks }), stripe });
}

/** 契約・事業所・求人・原稿・代表者と担当者をつくる */
async function seed({ status = 'active', withManuscript = true } = {}) {
  const org = await createOrganization(t.db, '社会福祉法人テスト会');
  await t.db.query("UPDATE organizations SET status = $2, stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_1' WHERE id = $1", [org.id, status]);
  await t.db.query("INSERT INTO line_users (line_user_id, display_name, organization_id, role) VALUES ('Uowner', '山田', $1, 'owner'), ('Ustaff', '佐藤', $1, 'staff')", [org.id]);
  const f = await saveFacility(t.db, { organizationId: org.id, name: 'すまいる清須', serviceType: '放課後等デイサービス' });
  const j = await saveJobPosting(t.db, { facilityId: f.id, jobType: '児童指導員', employmentType: '正職員', status: 'active' });
  let manuscriptId = null;
  if (withManuscript) {
    [{ id: manuscriptId }] = await t.db.query("INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, $2::jsonb) RETURNING id", [j.id, JSON.stringify(MANUSCRIPT)]);
  }
  return { org, f, j, manuscriptId };
}

const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');
const pb = (userId, data) => ({ type: 'postback', replyToken: 'rt', source: { type: 'user', userId }, postback: { data } });
const msg = (userId, text) => ({ type: 'message', replyToken: 'rt', source: { type: 'user', userId }, message: { type: 'text', text } });

async function send(event, { e = env, fetch = apis() } = {}) {
  const body = JSON.stringify({ events: [event] });
  const pending = [];
  const before = fetch.line.replies().length;
  const res = await handleWebhook(new Request(`${BASE}/api/webhook`, { method: 'POST', headers: { 'x-line-signature': sign(body) }, body }), e, {
    fetch,
    db: t.db,
    log: () => {},
    waitUntil: (p) => pending.push(p),
    sleep: async () => {},
  });
  assert.equal(res.status, 200);
  await Promise.all(pending);
  const replies = fetch.line.replies();
  return { messages: replies.length > before ? replies[replies.length - 1] : null, fetch };
}

const quickData = (m) => m.quickReply.items.map((i) => i.action.data);


const LABEL = 'すまいる清須・児童指導員（正職員）';
const REQUEST_ANSWER = `【会員へのひとこと】
未経験の方に届くよう、タイトルと仕事内容を見直しました。スカウトは保育士の資格がある方に絞ります。

【項目：訴求文タイトル】
【案1】
未経験OK｜先輩とペアで始める児童指導員

【案2】
未経験から療育の仕事へ。研修つきで安心

【案3】
子どもの「できた」を一緒に喜べる仕事です

【項目：仕事内容】
【案1】
放課後の子どもたちの活動を支えます

【案2】
運動療育を中心に、子どもの成長を支えます

【案3】
送迎と療育の補助から始められます

【スカウト】
推すこと：
・未経験OK・研修つき
送る相手：
・保育士の資格がある人

【担当への連絡】
・時給を1,300円に上げたい`;

const draftOf = async (userId) => (await t.db.query('SELECT body FROM request_drafts WHERE line_user_id = $1', [userId]))[0]?.body ?? null;

test('［ジョブメドレー管理］：求人が1つならすぐ「まとめて送ってください」。何通かに分けた文を［この内容で頼む］で1回の依頼にして、バッチに出す', async () => {
  const { org, j } = await seed();
  const fetch = apis({ endedAfterChecks: 99 });
  const start = await send(msg('Ustaff', 'ジョブメドレー管理'), { fetch });
  assert.equal(start.messages[0].text, REQUEST_TEXTS.ask(LABEL, 4), '求人が1つなら選ぶのを飛ばし、残りの回数とまとめ方を伝える');
  assert.deepEqual(quickData(start.messages[0]), [`m=auto&j=${j.id}`, 'm=drop']);

  const first = await send(msg('Ustaff', 'タイトルに未経験OKを入れたい'), { fetch });
  assert.equal(first.messages[0].text, REQUEST_TEXTS.received(4));
  assert.deepEqual(quickData(first.messages[0]), ['m=send', 'm=drop']);
  await send(msg('Ustaff', '①スカウトは保育士の資格がある人に'), { fetch });
  assert.equal(await draftOf('Ustaff'), 'タイトルに未経験OKを入れたい\n①スカウトは保育士の資格がある人に', '分けて送った文を1つにためる（文字はそのまま）');
  assert.equal((await send(msg('Ustaff', 'メニュー'), { fetch })).messages[0].template.text, '下から選んでください。', 'メニューの言葉は依頼に足さない');

  // メニューに移ったので下書きは消えている。もう一度
  await send(msg('Ustaff', 'ジョブメドレー管理'), { fetch });
  await send(msg('Ustaff', 'タイトルに未経験OKを入れたい\nスカウトは保育士の資格がある人に'), { fetch });
  const sent = await send(pb('Ustaff', 'm=send'), { fetch });
  assert.equal(sent.messages[0].text, REQUEST_TEXTS.started(3));
  assert.equal(await draftOf('Ustaff'), null);
  const [req] = fetch.claude.created();
  assert.match(req.custom_id, /^req-\d+$/);
  assert.deepEqual(req.params.output_config, { effort: 'max' });
  const prompt = req.params.messages[0].content;
  assert.match(prompt, /【会員の依頼】\nタイトルに未経験OKを入れたい\nスカウトは保育士の資格がある人に\n/);
  assert.match(prompt, /【いまのスカウトの作戦と送る相手】\nまだ登録がありません/);
  assert.match(prompt, /【項目：訴求文タイトル】\n【案1】/);
  assert.doesNotMatch(prompt, /新規作成してください/, '原稿を新しくつくる指示は入れない');
  assert.equal(await memberRevisionsUsed(t.db, org.id), 1);

  // 同じ求人の案をつくっている最中は、二重に受け付けない（下書きは残す）
  await send(msg('Uowner', 'ジョブメドレー管理'), { fetch });
  await send(msg('Uowner', '仕事内容も'), { fetch });
  assert.equal((await send(pb('Uowner', 'm=send'), { fetch })).messages[0].text, REQUEST_TEXTS.busy);
  assert.equal(await draftOf('Uowner'), '仕事内容も');
  assert.equal(fetch.claude.created().length, 1);
});

test('ご依頼の案ができたら、項目ごとのカルーセルとスカウトの案を送り、担当への連絡は運営へ → 項目ごとに選んで反映（スカウトはカルテに入る）', async () => {
  const { org, j } = await seed();
  const fetch = apis({ answer: () => succeeded(REQUEST_ANSWER) });
  await send(msg('Ustaff', 'ジョブメドレー管理'), { fetch });
  await send(msg('Ustaff', 'タイトルと仕事内容を未経験向けに。スカウトは保育士に。時給は1,300円に上げました'), { fetch });
  await send(pb('Ustaff', 'm=send'), { fetch });
  // 依頼の返事のついでに確かめ、終わっていたので案が届く
  const admin = fetch.line.pushes().find((p) => p.to === 'Uadmin');
  assert.match(admin.messages[0].text, /^【担当への連絡】ご依頼#\d+\n社会福祉法人テスト会／すまいる清須・児童指導員（正職員）\n依頼：佐藤さん\n・時給を1,300円に上げたい\n\n会員の依頼の文：\nタイトルと仕事内容を未経験向けに。/);
  const mine = fetch.line.pushes().filter((p) => p.to === 'Ustaff');
  assert.equal(mine.length, 1);
  const [head, title, duties, scout] = mine[0].messages;
  assert.equal(head.text, [REQUEST_TEXTS.ready(LABEL), '未経験の方に届くよう、タイトルと仕事内容を見直しました。スカウトは保育士の資格がある方に絞ります。', REQUEST_TEXTS.pickHint, REQUEST_TEXTS.scoutHint, REQUEST_TEXTS.forwarded('・時給を1,300円に上げたい')].join('\n\n'));
  assert.equal(title.contents.contents.length, 3);
  assert.equal(title.contents.contents[0].header.contents[0].text, '訴求文タイトル｜案1', '項目の名前を見出しに入れる');
  assert.equal(duties.contents.contents[2].body.contents[0].text, '送迎と療育の補助から始められます');
  assert.equal(scout.contents.contents.length, 1);
  assert.equal(scout.contents.contents[0].header.contents[0].text, 'スカウトの作戦と送る相手');
  assert.equal(scout.contents.contents[0].footer.contents[0].action.label, 'この内容にする');
  const rows = await t.db.query('SELECT id, field_key, reason, status, member_request_id FROM revision_requests ORDER BY id');
  assert.deepEqual(rows.map((r) => [r.field_key, r.reason, r.status]), [['title', 'request', 'proposed'], ['duties', 'request', 'proposed'], ['scout', 'request', 'proposed']]);
  const [mr] = await t.db.query('SELECT status, usage FROM member_requests');
  assert.equal(mr.status, 'done');
  assert.ok(mr.usage);

  // 訴求文タイトル：案2を選ぶ → 確認（依頼の案は、選んでも回数を使わない）→ 反映待ち → 運営が［反映しました］
  const titleId = rows[0].id;
  const pick = await send(pb('Uowner', `m=pick&r=${titleId}&i=1`), { fetch });
  assert.equal(pick.messages[0].template.text, REVISION_TEXTS.confirm(2, LABEL, '訴求文タイトル'));
  assert.equal((await send(pb('Uowner', `m=apply&r=${titleId}&i=1`), { fetch })).messages[0].text, REVISION_TEXTS.accepted);
  const notice = fetch.line.pushes().filter((p) => p.to === 'Uadmin').at(-1);
  assert.match(notice.messages[0].text, /^【反映のお願い】依頼#\d+\n社会福祉法人テスト会／すまいる清須・児童指導員（正職員）\n項目：訴求文タイトル（理由：ご依頼）\n依頼：山田さん\n/);
  assert.equal(notice.messages[1].text, '未経験から療育の仕事へ。研修つきで安心');
  assert.equal((await send(pb('Ustaff', `m=apply&r=${titleId}&i=0`), { fetch })).messages[0].text, REVISION_TEXTS.alreadyAccepted, '2回目は受け付け済み');
  assert.equal((await send(pb('Uowner', `m=applied&r=${titleId}`), { fetch })).messages, null, '会員は［反映しました］を押せない');
  assert.equal((await send(pb('Uadmin', `m=applied&r=${titleId}`), { fetch })).messages[0].text, REVISION_TEXTS.adminApplied(titleId));
  const done = fetch.line.pushes().filter((p) => p.messages[0].text === REVISION_TEXTS.applied(LABEL, '訴求文タイトル'));
  assert.deepEqual(done.map((p) => p.to).sort(), ['Uowner', 'Ustaff']);
  const [latest] = await t.db.query('SELECT fields, model FROM manuscripts ORDER BY id DESC LIMIT 1');
  assert.equal(latest.fields.title, '未経験から療育の仕事へ。研修つきで安心');
  assert.equal(latest.fields.duties, '仕事内容の本文', 'ほかの項目はそのまま');
  assert.equal(latest.model, `改善案#${titleId}`);

  // スカウト：確認 → 運営に「変更のお願い」→［反映しました］でカルテのスカウトの欄に入る（原稿は変えない）
  const scoutId = rows[2].id;
  assert.equal((await send(pb('Ustaff', `m=pick&r=${scoutId}&i=0`), { fetch })).messages[0].template.text, REVISION_TEXTS.confirmScout(LABEL));
  assert.equal((await send(pb('Ustaff', `m=apply&r=${scoutId}&i=0`), { fetch })).messages[0].text, REVISION_TEXTS.acceptedScout);
  const scoutNotice = fetch.line.pushes().filter((p) => p.to === 'Uadmin').at(-1);
  assert.match(scoutNotice.messages[0].text, /^【変更のお願い】依頼#\d+\n.+\n項目：スカウトの作戦と送る相手\n依頼：佐藤さん\n/);
  const manuscripts = (await t.db.query('SELECT count(*)::int AS n FROM manuscripts'))[0].n;
  await send(pb('Uadmin', `m=applied&r=${scoutId}`), { fetch });
  assert.equal(fetch.line.pushes().at(-1).messages[0].text, REVISION_TEXTS.appliedScout(LABEL));
  const [job] = await t.db.query('SELECT scout_plan FROM job_postings WHERE id = $1', [j.id]);
  assert.equal(job.scout_plan, '推すこと：\n・未経験OK・研修つき\n送る相手：\n・保育士の資格がある人');
  assert.equal((await t.db.query('SELECT count(*)::int AS n FROM manuscripts'))[0].n, manuscripts, 'スカウトでは原稿をつくらない');
  assert.equal(await memberRevisionsUsed(t.db, org.id), 1, '1回の依頼で、いくつ反映しても1回');
});

test('依頼：決まりに合わない案は落とす。案がなく担当への連絡だけなら回数に数えず運営へ。何も読み取れなければ失敗（数えない）。［やめる］もできる', async () => {
  assert.deepEqual(keepValidOptions(['<div>M.Tさんの声</div>', '<div><p>✔ 月給</p></div>', 'ただの文'], MANUSCRIPT, 'appeal', { staffVoices: [] }), ['<div><p>✔ 月給</p></div>']);
  assert.deepEqual(keepValidOptions(['同じ', '別'], MANUSCRIPT, 'title', { otherTitles: ['同じ'] }), ['別']);

  const { org } = await seed();
  const ask = async (fetch, words) => {
    await send(msg('Ustaff', 'ジョブメドレー管理'), { fetch });
    await send(msg('Ustaff', words), { fetch });
    return send(pb('Ustaff', 'm=send'), { fetch });
  };
  const forward = apis({ answer: () => succeeded('【会員へのひとこと】\n掲載の停止は担当が行います。\n\n【スカウト】\nなし\n\n【担当への連絡】\n・保育士の求人の掲載を止めたい') });
  await ask(forward, '保育士の求人の掲載を止めてください');
  assert.equal(forward.line.pushes().find((p) => p.to === 'Ustaff').messages[0].text, `${REQUEST_TEXTS.forwardedOnly(LABEL)}\n\n掲載の停止は担当が行います。`);
  assert.match(forward.line.pushes().find((p) => p.to === 'Uadmin').messages[0].text, /・保育士の求人の掲載を止めたい/);
  assert.equal((await t.db.query('SELECT status FROM member_requests'))[0].status, 'forwarded');
  assert.equal(await memberRevisionsUsed(t.db, org.id), 0, '担当へ回しただけの依頼は数えない');

  const bad = apis({ answer: () => succeeded('【項目：訴求文】\n【案1】\n<div>M.Tさん（30代）の声</div>\n\n【案2】\nスタッフの声：楽しいです') });
  await ask(bad, '訴求文にスタッフの声を入れて');
  assert.equal(bad.line.pushes().find((p) => p.to === 'Ustaff').messages[0].text, REQUEST_TEXTS.failed);
  assert.match(bad.line.pushes().find((p) => p.to === 'Uadmin').messages[0].text, /^【お知らせ】会員のご依頼の案をつくれませんでした（ご依頼#\d+・社会福祉法人テスト会）\n理由：決まりに合う案ができませんでした/);
  assert.equal(await memberRevisionsUsed(t.db, org.id), 0, 'つくれなかった依頼は数えない');

  const fetch = apis({ answer: () => succeeded(REQUEST_ANSWER) });
  await ask(fetch, '未経験向けに');
  const [{ id }] = await t.db.query("SELECT id FROM revision_requests WHERE status = 'proposed' AND field_key = 'duties'");
  assert.equal((await send(pb('Ustaff', `m=cancel&r=${id}`), { fetch })).messages[0].text, REVISION_TEXTS.canceled);
  assert.equal((await send(pb('Ustaff', `m=apply&r=${id}&i=0`), { fetch })).messages[0].text, REVISION_TEXTS.expired);
});

test('おまかせ：文字を打たずに頼める（最大品質で切れたら1段下げて1回だけつくり直す）。7日以内の同じおまかせは前の案を見せて回数を使わず、［新しく頼む］で新しくつくる', async () => {
  const { org, j } = await seed();
  const fetch = apis({
    answer: (params) =>
      params.output_config.effort === 'max'
        ? { type: 'succeeded', message: { stop_reason: 'max_tokens', content: [] } }
        : succeeded('【項目：訴求文タイトル】\n【案1】\nA案\n\n【案2】\nB案\n\n【案3】\nC案'),
  });
  await send(msg('Ustaff', 'ジョブメドレー管理'), { fetch });
  assert.equal((await send(pb('Ustaff', `m=auto&j=${j.id}`), { fetch })).messages[0].text, REQUEST_TEXTS.started(3));
  assert.match(fetch.claude.created()[0].params.messages[0].content, new RegExp(`【会員の依頼】\\n${AUTO_INSTRUCTION.replace(/[()（）]/g, '.')}`));
  assert.equal(fetch.line.pushes().length, 0, '切れたので、つくり直しに出した');
  await send(msg('Ustaff', 'メニュー'), { fetch });
  assert.deepEqual(fetch.claude.created().map((r) => r.params.output_config.effort), ['max', 'xhigh']);
  const ready = fetch.line.pushes().find((p) => p.to === 'Ustaff');
  assert.equal(ready.messages[0].text, `${REQUEST_TEXTS.ready(LABEL)}\n\n${REQUEST_TEXTS.pickHint}`);

  const reuse = await send(pb('Ustaff', `m=auto&j=${j.id}`), { fetch });
  assert.equal(reuse.messages[0].text, REQUEST_TEXTS.reuse);
  assert.equal(reuse.messages[1].contents.contents[0].body.contents[0].text, 'A案');
  assert.equal(reuse.messages[2].template.text, REQUEST_TEXTS.reuseNew(3));
  assert.equal(reuse.messages[2].template.actions[0].data, `m=auto&j=${j.id}&n=1`);
  assert.equal(fetch.claude.created().length, 2, '頭脳には頼まない');
  assert.equal(await memberRevisionsUsed(t.db, org.id), 1);
  assert.equal((await send(pb('Ustaff', `m=auto&j=${j.id}&n=1`), { fetch })).messages[0].text, REQUEST_TEXTS.started(2));
});

test('［ジョブメドレー管理］：求人が2つ以上なら選ぶ。原稿がない・ほかの契約の求人・1日と1か月の上限・停止中は断る。下書きは60分で切れ、ほかのメニューに移ると消える', async () => {
  const { org, f, j } = await seed({ withManuscript: false });
  assert.equal((await send(msg('Uowner', 'ジョブメドレー管理'))).messages[0].text, REQUEST_TEXTS.noJobs);

  // ほかの契約の会員からは見えない
  const other = await createOrganization(t.db, '別の法人');
  await t.db.query("INSERT INTO line_users (line_user_id, organization_id, role) VALUES ('Uother', $1, 'owner')", [other.id]);
  await t.db.query("INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, $2::jsonb)", [j.id, JSON.stringify(MANUSCRIPT)]);
  assert.equal((await send(pb('Uother', `m=job&j=${j.id}`))).messages[0].text, REVISION_TEXTS.notFound);
  assert.equal((await send(pb('Uother', `m=auto&j=${j.id}`))).messages[0].text, REVISION_TEXTS.notFound);

  // 求人が2つ以上なら、まとめ方を伝えてから選んでもらう
  const j2 = await saveJobPosting(t.db, { facilityId: f.id, jobType: '保育士', employmentType: 'パート・アルバイト', status: 'active' });
  await t.db.query("INSERT INTO manuscripts (job_posting_id, fields) VALUES ($1, $2::jsonb)", [j2.id, JSON.stringify(MANUSCRIPT)]);
  const start = await send(msg('Uowner', 'ジョブメドレー管理'));
  assert.equal(start.messages[0].text, REQUEST_TEXTS.intro(4));
  assert.deepEqual(quickData(start.messages[0]), [`m=job&j=${j.id}`, `m=job&j=${j2.id}`]);
  assert.equal((await send(pb('Uowner', `m=job&j=${j2.id}`))).messages[0].text, REQUEST_TEXTS.ask('すまいる清須・保育士（パート・アルバイト）', 4));

  // 下書き：60分たったら切れる（1日以内なら知らせる）。切れたあとの文は、ふつうのメッセージ
  await t.db.query("UPDATE request_drafts SET updated_at = now() - interval '61 minutes'");
  assert.equal((await send(msg('Uowner', '仕事内容を直したい'))).messages[0].text, REQUEST_TEXTS.expired);
  assert.equal((await send(msg('Uowner', 'よろしくお願いします'))).messages, null);
  assert.equal((await send(pb('Uowner', 'm=send'))).messages[0].text, REQUEST_TEXTS.expired);
  // ［相談する］に移ったら下書きを消す（相談の文を依頼に足さない）
  await send(pb('Uowner', `m=job&j=${j.id}`));
  assert.equal((await send(pb('Uowner', 'm=consult'))).messages[0].text, TEXTS.consult);
  assert.equal((await send(msg('Uowner', '面接に来ない人が多いです'))).messages, null);
  // ［やめる］
  await send(pb('Uowner', `m=job&j=${j.id}`));
  assert.equal((await send(pb('Uowner', 'm=drop'))).messages[0].text, REQUEST_TEXTS.dropped);
  assert.equal(await draftOf('Uowner'), null);

  const limited = { ...env, REVISION_DAILY_LIMIT: '1' };
  const fetch = apis({ endedAfterChecks: 99 });
  assert.equal((await send(pb('Uowner', `m=auto&j=${j.id}`), { e: limited, fetch })).messages[0].text, REQUEST_TEXTS.started(3));
  assert.equal((await send(pb('Uowner', `m=auto&j=${j2.id}`), { e: limited, fetch })).messages[0].text, REVISION_TEXTS.limit(1));
  const monthly = { ...env, REVISION_DAILY_LIMIT: '9', REVISION_MONTHLY_LIMIT: '1' };
  assert.equal((await send(pb('Uowner', `m=auto&j=${j2.id}`), { e: monthly, fetch })).messages[0].text, REVISION_TEXTS.monthlyLimit(1));
  assert.equal((await send(msg('Uowner', 'ジョブメドレー管理'), { e: monthly })).messages[0].text, REVISION_TEXTS.monthlyLimit(1), '回数を使い切ったら、はじめから断る');
  assert.equal(await memberRevisionsUsed(t.db, org.id), 1);

  await t.db.query("UPDATE organizations SET status = 'paused'");
  assert.equal((await send(msg('Uowner', 'ジョブメドレー管理'))).messages[0].text, REVISION_TEXTS.paused);
});

/** Stripeのにせもの（ポータルの設定とセッション） */
function fakeStripe() {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, body: new URLSearchParams(init.body ?? '') });
    const json = (b) => new Response(JSON.stringify(b));
    if (u.pathname === '/v1/billing_portal/configurations') return json({ id: 'bpc_1' });
    if (u.pathname === '/v1/billing_portal/sessions') return json({ id: 'bps_1', url: 'https://billing.stripe.com/p/session/test_1' });
    return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

test('カードの変更：代表者だけがリンクを受け取り、開くと支払い方法だけ変えられるポータルへ移る（設定は1回だけつくる）', async () => {
  await seed();
  const stripe = fakeStripe();
  const fetch = apis({ stripe });
  assert.equal((await send(pb('Ustaff', 'm=card'), { fetch })).messages[0].text, CARD_TEXTS.ownerOnly);
  const res = await send(pb('Uowner', 'm=card'), { fetch });
  const uri = res.messages[0].template.actions[0].uri;
  assert.match(uri, /^https:\/\/medihomini-line\.vercel\.app\/api\/card\?t=[\w-]{22}$/);

  const open = (u) => handleCard(new Request(u), env, { db: t.db, fetch: stripe, log: () => {} });
  const r1 = await open(uri);
  assert.equal(r1.status, 303);
  assert.equal(r1.headers.get('location'), 'https://billing.stripe.com/p/session/test_1');
  const config = stripe.calls.find((c) => c.path === '/v1/billing_portal/configurations').body;
  assert.equal(config.get('features[payment_method_update][enabled]'), 'true');
  assert.equal(config.get('features[subscription_cancel][enabled]'), 'false');
  assert.equal(config.get('business_profile[terms_of_service_url]'), `${BASE}/terms`);
  const session = stripe.calls.find((c) => c.path === '/v1/billing_portal/sessions').body;
  assert.equal(session.get('customer'), 'cus_1');
  assert.equal(session.get('configuration'), 'bpc_1');

  await open(uri);
  assert.equal(stripe.calls.filter((c) => c.path === '/v1/billing_portal/configurations').length, 1, '設定は覚えておいて使い回す');

  assert.equal((await open(`${BASE}/api/card?t=nope`)).status, 410);
  await t.db.query("UPDATE card_links SET expires_at = now() - interval '1 minute'");
  assert.equal((await open(uri)).status, 410);
});

const stripeEvent = async (type, object, { fetch } = {}) => {
  const body = JSON.stringify({ type, data: { object } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', env.STRIPE_WEBHOOK_SECRET).update(`${ts}.${body}`).digest('hex');
  const res = await handleStripeWebhook(new Request(`${BASE}/api/stripe/webhook`, { method: 'POST', headers: { 'stripe-signature': `t=${ts},v1=${sig}` }, body }), env, { db: t.db, fetch, log: () => {} });
  return res.status;
};

test('支払いが止まったら停止中にして代表者にカードの変更ボタンを送る（再試行のたびには送らない）。戻ったら再開を知らせる', async () => {
  await seed();
  const fetch = apis();
  assert.equal(await stripeEvent('invoice.payment_failed', { customer: 'cus_1' }, { fetch }), 200);
  assert.equal((await t.db.query('SELECT status FROM organizations'))[0].status, 'paused');
  let pushes = fetch.line.pushes();
  assert.deepEqual(pushes.map((p) => p.to), ['Uowner']);
  assert.equal(pushes[0].messages[0].template.text, CARD_TEXTS.paymentFailed);
  assert.match(pushes[0].messages[0].template.actions[0].uri, /\/api\/card\?t=/);

  await stripeEvent('invoice.payment_failed', { customer: 'cus_1' }, { fetch });
  assert.equal(fetch.line.pushes().length, 1);

  await stripeEvent('invoice.paid', { customer: 'cus_1' }, { fetch });
  pushes = fetch.line.pushes();
  assert.equal(pushes[1].messages[0].text, CARD_TEXTS.resumed);
  assert.equal((await t.db.query('SELECT status FROM organizations'))[0].status, 'active');
});

test('定期実行：終わったバッチを受け取って知らせる。CRON_SECRET があれば合言葉のない呼び出しは断る', async () => {
  const { j } = await seed();
  const fetch = apis({ endedAfterChecks: 2, answer: () => succeeded('【項目：歓迎要件】\n【案1】\nA\n\n【案2】\nB\n\n【案3】\nC') });
  await send(pb('Ustaff', `m=auto&j=${j.id}`), { fetch });
  assert.equal(fetch.line.pushes().length, 0, '1回目の確認ではまだ');
  await t.db.query("UPDATE member_requests SET checked_at = now() - interval '1 minute'");
  const cron = (headers = {}, e = env) => handleBrainCron(new Request(`${BASE}/api/cron/brain`, { headers }), e, { db: t.db, fetch, log: () => {} });
  assert.equal((await cron({}, { ...env, CRON_SECRET: 's3cret' })).status, 401);
  const res = await cron({ authorization: 'Bearer s3cret' }, { ...env, CRON_SECRET: 's3cret' });
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.checked, 1);
  assert.equal(body.finished, 1);
  assert.equal(body.weekly.sent, 0, '数字がないので週次レポートは送らない');
  assert.equal(body.monthly.started, 0, '今月はじめた契約には、毎月の配信をつくらない');
  assert.equal(fetch.line.pushes()[0].messages[0].text, `${REQUEST_TEXTS.ready(LABEL)}\n\n${REQUEST_TEXTS.pickHint}`);
  assert.equal(fetch.line.pushes()[0].messages[1].contents.contents[0].header.contents[0].text, '歓迎要件｜案1');
});
