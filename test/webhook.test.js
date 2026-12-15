import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook } from '../lib/webhook.js';
import { verifySignature } from '../lib/line.js';
import {
  buildReply,
  KEYWORDS,
  SERVICE_TEXT,
  PRICE_TEXT_BEFORE_RELEASE,
  PRICE_TEXT_RELEASED,
} from '../lib/replies.js';

const SECRET = 'test-secret';
const TOKEN = 'test-token';
const env = { LINE_CHANNEL_SECRET: SECRET, LINE_CHANNEL_ACCESS_TOKEN: TOKEN };

const sign = (body) => createHmac('sha256', SECRET).update(body).digest('base64');

function makeRequest(payload, { signature } = {}) {
  const body = JSON.stringify(payload);
  return new Request('https://example.com/api/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-line-signature': signature ?? sign(body) },
    body,
  });
}

const textEvent = (text) => ({
  type: 'message',
  replyToken: 'reply-token-1',
  message: { type: 'text', text },
});

function recordingFetch() {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response('{}', { status: 200 });
  };
  fn.calls = calls;
  return fn;
}

test('LINEの接続確認（eventsが空）には200を返し、返事は送らない', async () => {
  const fetch = recordingFetch();
  const res = await handleWebhook(makeRequest({ destination: 'x', events: [] }), env, { fetch });
  assert.equal(res.status, 200);
  assert.equal(fetch.calls.length, 0);
});

test('署名が違うリクエストは401で断る', async () => {
  const fetch = recordingFetch();
  const req = makeRequest({ events: [textEvent('サービス内容')] }, { signature: 'wrong' });
  const res = await handleWebhook(req, env, { fetch });
  assert.equal(res.status, 401);
  assert.equal(fetch.calls.length, 0);
});

test('キーが設定されていないときは500を返す', async () => {
  const res = await handleWebhook(makeRequest({ events: [] }), {}, { fetch: recordingFetch(), log: () => {} });
  assert.equal(res.status, 500);
});

test('「サービス内容」には、サービス内容の文を返信APIで返す', async () => {
  const fetch = recordingFetch();
  const res = await handleWebhook(makeRequest({ events: [textEvent('サービス内容')] }), env, { fetch });
  assert.equal(res.status, 200);
  assert.equal(fetch.calls.length, 1);
  const [call] = fetch.calls;
  assert.equal(call.url, 'https://api.line.me/v2/bot/message/reply');
  assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(call.body, {
    replyToken: 'reply-token-1',
    messages: [{ type: 'text', text: SERVICE_TEXT }],
  });
});

test('リッチメニューの4つのボタンの文字すべてに返事がある', () => {
  for (const k of Object.values(KEYWORDS)) assert.ok(buildReply(textEvent(k)), k);
});

test('リリース前の「料金・申し込み」は、受付開始の案内を返す', () => {
  assert.deepEqual(buildReply(textEvent('料金・申し込み'), {}), [
    { type: 'text', text: PRICE_TEXT_BEFORE_RELEASE },
  ]);
});

test('リリース後（RELEASEDとSIGNUP_URLあり）は、申し込みボタンを付ける', () => {
  const messages = buildReply(textEvent('料金・申し込み'), {
    RELEASED: 'true',
    SIGNUP_URL: 'https://example.com/signup',
  });
  assert.equal(messages[0].text, PRICE_TEXT_RELEASED);
  assert.equal(messages[1].template.actions[0].uri, 'https://example.com/signup');
});

test('「メニュー」には、ボタン付きのメニューを返す（パソコン版LINE向け）', () => {
  const [m] = buildReply(textEvent('メニュー'));
  assert.equal(m.type, 'template');
  assert.deepEqual(m.template.actions.map((a) => a.text), Object.values(KEYWORDS));
  for (const a of m.template.actions) assert.ok(a.label.length <= 20);
});

test('自由に書かれた質問には自動で返さない（チャットで手で返す）', async () => {
  const fetch = recordingFetch();
  await handleWebhook(makeRequest({ events: [textEvent('面接の日程について相談したいです')] }), env, { fetch });
  assert.equal(fetch.calls.length, 0);
});

test('返事の送信に失敗しても200を返し、ログに残す', async () => {
  const failing = async () => new Response('error', { status: 500 });
  const logs = [];
  const req = makeRequest({ events: [textEvent('質問する')] });
  const res = await handleWebhook(req, env, { fetch: failing, log: (e) => logs.push(e) });
  assert.equal(res.status, 200);
  assert.equal(logs.length, 1);
});

test('verifySignatureは正しい署名だけを通す', () => {
  const body = '{"events":[]}';
  assert.equal(verifySignature(body, sign(body), SECRET), true);
  assert.equal(verifySignature(body, sign(`${body} `), SECRET), false);
  assert.equal(verifySignature(body, null, SECRET), false);
});
