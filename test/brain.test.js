// 頭脳（Claude API の呼び出しと、ジョブメドレーの原稿づくり）を確かめる。本物のAPIは呼ばない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callClaude, ClaudeError, API_URL, ANTHROPIC_VERSION } from '../lib/brain/claude.js';
import { taskConfig } from '../lib/brain/models.js';
import {
  FIELDS,
  manuscriptSystem,
  manuscriptUserContent,
  parseManuscript,
  tidyManuscript,
  checkManuscript,
  generateManuscript,
  proposeFieldRevisions,
  formatManuscript,
} from '../lib/brain/manuscript.js';
import * as K from '../lib/brain/knowledge/jobmedley.js';

const noSleep = async () => {};

/** Claude APIのにせもの。answers は順に返す応答（{status, json, sse, headers}） */
function fakeClaude(answers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a.sse) return new Response(a.sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    return new Response(JSON.stringify(a.json ?? {}), { status: a.status ?? 200, headers: a.headers ?? {} });
  };
  fn.calls = calls;
  return fn;
}

const sse = (text, { stop = 'end_turn' } = {}) => {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const half = Math.ceil(text.length / 2);
  return [
    ev('message_start', { message: { model: 'claude-opus-5-5', usage: { input_tokens: 1200, cache_read_input_tokens: 900 } } }),
    ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: '考えています' } }),
    ev('content_block_stop', { index: 0 }),
    ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
    ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: text.slice(0, half) } }),
    ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: text.slice(half) } }),
    ev('content_block_stop', { index: 1 }),
    ev('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 3456 } }),
    ev('message_stop', {}),
  ].join('');
};

test('モデルの設定：原稿はOpusの最大品質、書き分けはOpusのhigh、やりとりはSonnet。環境変数で切り替えられる', () => {
  assert.deepEqual(taskConfig('creative'), { model: 'claude-opus-5-5', effort: 'max', maxTokens: 128000 });
  assert.deepEqual(taskConfig('scoutWriting'), { model: 'claude-opus-5-5', effort: 'high', maxTokens: 16000 });
  assert.equal(taskConfig('chat').model, 'claude-sonnet-5-5');
  assert.deepEqual(taskConfig('creative', { BRAIN_CREATIVE_MODEL: 'claude-opus-6', BRAIN_CREATIVE_MAX_TOKENS: '80000' }), {
    model: 'claude-opus-6',
    effort: 'max',
    maxTokens: 80000,
  });
  assert.equal(taskConfig('scoutWriting', { BRAIN_SCOUT_WRITING_EFFORT: 'xhigh' }).effort, 'xhigh');
  assert.throws(() => taskConfig('unknown'));
});

test('Claude API：effort を output_config で送り、本文だけを返す（考えた部分は捨てる）', async () => {
  const api = fakeClaude([{ json: { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', usage: { output_tokens: 5 }, content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'こんにちは' }] } }]);
  const res = await callClaude({ apiKey: 'sk-ant-test', model: 'claude-sonnet-5-5', effort: 'medium', maxTokens: 100, system: 'sys', messages: [{ role: 'user', content: 'hi' }], fetchImpl: api });
  assert.equal(res.text, 'こんにちは');
  const [call] = api.calls;
  assert.equal(call.url, API_URL);
  assert.equal(call.init.headers['x-api-key'], 'sk-ant-test');
  assert.equal(call.init.headers['anthropic-version'], ANTHROPIC_VERSION);
  assert.deepEqual(call.body.output_config, { effort: 'medium' });
  assert.equal(call.body.max_tokens, 100);
  assert.equal('stream' in call.body, false);
});

test('Claude API：ストリームで受け取り、本文をつなげる', async () => {
  const api = fakeClaude([{ sse: sse('ジョブメドレーの原稿です') }]);
  const res = await callClaude({ apiKey: 'k', model: 'claude-opus-5-5', effort: 'max', maxTokens: 64000, messages: [], stream: true, fetchImpl: api });
  assert.equal(res.text, 'ジョブメドレーの原稿です');
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.usage.output_tokens, 3456);
  assert.equal(res.usage.cache_read_input_tokens, 900);
  assert.equal(api.calls[0].body.stream, true);
});

test('Claude API：混雑（529・429）は待って送り直し、だめなら失敗。400はすぐ失敗。キーがなければ呼ばない', async () => {
  const waits = [];
  const sleep = async (ms) => waits.push(ms);
  const ok = { json: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } };
  const busy = fakeClaude([{ status: 529, json: { error: { type: 'overloaded_error' } } }, { status: 429, headers: { 'retry-after': '3' }, json: {} }, ok]);
  assert.equal((await callClaude({ apiKey: 'k', model: 'm', maxTokens: 1, messages: [], fetchImpl: busy, sleep })).text, 'ok');
  assert.deepEqual(waits, [2000, 3000]);

  const alwaysBusy = fakeClaude([{ status: 529, json: { error: { type: 'overloaded_error' } } }]);
  await assert.rejects(callClaude({ apiKey: 'k', model: 'm', maxTokens: 1, messages: [], fetchImpl: alwaysBusy, sleep: noSleep }), (e) => e instanceof ClaudeError && e.status === 529 && e.retryable);
  assert.equal(alwaysBusy.calls.length, 4, '最初の1回＋送り直し3回');

  const bad = fakeClaude([{ status: 400, json: { error: { type: 'invalid_request_error', message: 'bad' } } }]);
  await assert.rejects(callClaude({ apiKey: 'k', model: 'm', maxTokens: 1, messages: [], fetchImpl: bad, sleep: noSleep }), (e) => e.status === 400 && !e.retryable);
  assert.equal(bad.calls.length, 1);

  await assert.rejects(callClaude({ apiKey: '', model: 'm', maxTokens: 1, messages: [], fetchImpl: bad }), (e) => e.type === 'not_configured');
});

test('Claude API：出力が上限で切れたら失敗にする（途中までの原稿を使わない）', async () => {
  const api = fakeClaude([{ sse: sse('途中まで', { stop: 'max_tokens' }) }]);
  await assert.rejects(callClaude({ apiKey: 'k', model: 'm', maxTokens: 10, messages: [], stream: true, fetchImpl: api }), (e) => e.type === 'truncated');
});

test('原稿の指示：ツールの知識をそのまま使い（キャッシュ対象）、メディホー mini の決まりで上書きする', () => {
  const [knowledge, rules] = manuscriptSystem();
  assert.deepEqual(knowledge.cache_control, { type: 'ephemeral' });
  for (const part of [K.DECORATION_TYPES, K.COLOR_THEMES, K.FIELD_SPEC, K.JOBMEDLEY_WRITING_RULES, K.JOBMEDLEY_STRUCTURE_TEMPLATE]) {
    assert.ok(knowledge.text.includes(part.trim().slice(0, 40)));
  }
  assert.ok(rules.text.includes('上のナレッジより優先する'));
  assert.ok(rules.text.includes('「必ず2名分」「年齢はランダムに生成」は使わない'));
  assert.ok(rules.text.includes('オープニングスタッフ'));
  for (const f of FIELDS) assert.ok(rules.text.includes(`■ ${f.label}`), f.label);
});

test('原稿の依頼文：実際のスタッフの声だけを渡し、ないときは「なし」。わからない項目は（要確認）', () => {
  const base = { facilityName: 'すまいる清須', serviceType: '放課後等デイサービス', prefecture: '愛知県', city: '清須市', jobType: '児童指導員', salary: '月給24万円〜' };
  const none = manuscriptUserContent(base);
  assert.match(none, /【スタッフの声】\nなし（スタッフの声のセクションは入れない）/);
  assert.match(none, /【勤務時間】（要確認）/);
  assert.match(none, /【勤務地】愛知県清須市/);
  assert.match(none, /【オープン前】いいえ/);

  const voices = manuscriptUserContent({ ...base, staffVoices: [{ initials: 'M.T', ageBand: '30代前半', jobType: '児童指導員', years: '3年', qa: [{ q: '入社の決め手は？', a: '見学で子どもたちの笑顔を見て。' }] }], otherTitles: ['既存のタイトル'] });
  assert.match(voices, /M\.Tさん（30代前半／児童指導員／勤続3年）\n── 入社の決め手は？\n見学で子どもたちの笑顔を見て。/);
  assert.match(voices, /【掲載中のほかの求人のタイトル】\n・既存のタイトル/);

  const opening = manuscriptUserContent({ ...base, preOpening: true, openingDate: '2027年4月', staffVoices: [{ initials: 'A.B' }] });
  assert.match(opening, /【オープン前】はい（2027年4月にOPEN予定）/);
  assert.match(opening, /なし（新規オープン前のため/, 'オープン前は声を渡さない');
});

const SAMPLE = FIELDS.map((f) => {
  const label = f.key === 'salaryNote' ? '給与備考' : f.label; // 見出しの揺れ
  const body = {
    title: '🌈月給24万円〜｜年間休日120日',
    appeal: '<div style="color:#333">\n  <p>✅ 月給24万円〜</p>\n</div>',
    hours: '⏰ 勤務時間\n✅ 9:00〜18:00（休憩60分）',
    holidays: '📅 休日\n・（要確認）',
  }[f.key] ?? `${f.label}の本文`;
  return `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n■ ${label}\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n${body}`;
}).join('\n\n');

test('出力を12項目に分け、✅は✔に、訴求文は1行に整える', () => {
  const fields = tidyManuscript(parseManuscript(SAMPLE));
  assert.equal(Object.keys(fields).length, 12);
  assert.equal(fields.salaryNote, '給与の備考の本文', '「給与備考」も給与の備考として読む');
  assert.equal(fields.appeal, '<div style="color:#333"><p>✔ 月給24万円〜</p></div>');
  assert.equal(fields.hours, '⏰ 勤務時間\n✔ 9:00〜18:00（休憩60分）');
  const { issues, needsConfirmation } = checkManuscript(fields, {});
  assert.deepEqual(issues, []);
  assert.deepEqual(needsConfirmation, ['holidays'], '（要確認）の項目は会員に確かめる');
});

test('決まりのチェック：足りない項目・作った声・同じタイトル・危ないHTML', () => {
  const fields = tidyManuscript(parseManuscript(SAMPLE));
  delete fields.selection;
  fields.appeal = '<div><h3>スタッフの声</h3><p>M.Tさん（20代後半）</p><img src=x onerror=alert(1)></div>';
  const { issues } = checkManuscript(fields, { otherTitles: ['🌈月給24万円〜｜年間休日120日'] });
  const codes = issues.map((i) => i.code).sort();
  assert.deepEqual(codes, ['appeal_unsafe', 'duplicate_title', 'missing', 'staff_voice_not_allowed']);
  // 実際の声があれば、声のセクションはよい
  const ok = checkManuscript(fields, { staffVoices: [{ initials: 'M.T' }] }).issues.map((i) => i.code);
  assert.equal(ok.includes('staff_voice_not_allowed'), false);
  // オープン前は、声があっても入れてはいけない
  assert.ok(checkManuscript(fields, { preOpening: true, staffVoices: [{ initials: 'M.T' }] }).issues.some((i) => i.code === 'staff_voice_not_allowed'));
});

test('原稿をつくる：Opusの最大品質・ストリームで頼み、12項目に分けてチェックまでする', async () => {
  const api = fakeClaude([{ sse: sse(SAMPLE) }]);
  const res = await generateManuscript({ facilityName: 'すまいる清須', jobType: '児童指導員' }, { env: { ANTHROPIC_API_KEY: 'k' }, fetchImpl: api });
  const body = api.calls[0].body;
  assert.equal(body.model, 'claude-opus-5-5');
  assert.deepEqual(body.output_config, { effort: 'max' });
  assert.equal(body.max_tokens, 128000);
  assert.equal(body.stream, true);
  assert.equal(body.system.length, 2);
  assert.match(body.messages[0].content, /【事業所名】すまいる清須/);
  assert.equal(Object.keys(res.fields).length, 12);
  assert.deepEqual(res.needsConfirmation, ['holidays']);
  assert.equal(res.usage.output_tokens, 3456);
});

test('1つの項目の直し方を3案つくる（会員がボタンで選ぶ）', async () => {
  const fields = tidyManuscript(parseManuscript(SAMPLE));
  const answer = '【案1】\n🌈月給24万円〜｜残業ほぼなし\n\n【案2】\n✨年間休日120日｜土日休み\n\n【案3】\n🎓未経験OK｜研修3か月';
  const api = fakeClaude([{ sse: sse(answer) }]);
  const res = await proposeFieldRevisions(fields, 'title', { reason: '閲覧が少ない', env: { ANTHROPIC_API_KEY: 'k' }, fetchImpl: api });
  assert.deepEqual(res.options, ['🌈月給24万円〜｜残業ほぼなし', '✨年間休日120日｜土日休み', '🎓未経験OK｜研修3か月']);
  const content = api.calls[0].body.messages[0].content;
  assert.match(content, /「訴求文タイトル」だけについて、直し方の案を3つ/);
  assert.match(content, /【直したい理由】閲覧が少ない/);
  assert.ok(content.includes(formatManuscript(fields)));
  await assert.rejects(proposeFieldRevisions(fields, 'nope', { env: { ANTHROPIC_API_KEY: 'k' }, fetchImpl: api }));
});
