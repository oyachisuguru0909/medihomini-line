import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateCode,
  parseInviteCode,
  formatExpiry,
  registerUrl,
  addFriendUrl,
  CODE_ALPHABET,
} from '../lib/invite.js';
import { handleInvitePage, resetBotCache } from '../lib/invite-page.js';
import { fakeLine } from './helpers.js';

beforeEach(() => resetBotCache());

test('招待コードは8文字で、見まちがえやすい文字（I L O 0 1）を使わず、数字を必ずふくむ', () => {
  for (let i = 0; i < 300; i += 1) {
    const code = generateCode();
    assert.match(code, new RegExp(`^[${CODE_ALPHABET}]{8}$`));
    assert.match(code, /[2-9]/);
    assert.doesNotMatch(code, /[ILO01]/);
  }
  const lettersOnly = generateCode(() => 0); // 乱数が全部Aでも数字が入る
  assert.match(lettersOnly, /[2-9]/);
});

test('送られた文字から招待コードを読み取る', () => {
  const cases = [
    ['ABCD-EF23', 'ABCDEF23'],
    ['abcd ef23', 'ABCDEF23'],
    ['招待コード ABCD-EF23', 'ABCDEF23'],
    ['招待コード：ＡＢＣＤ－ＥＦ２３', 'ABCDEF23'],
    ['ABCDーEF23', 'ABCDEF23'],
    ['招待コード STANDARD', 'STANDARD'],
  ];
  for (const [input, code] of cases) assert.deepEqual(parseInviteCode(input), { code }, input);
  assert.deepEqual(parseInviteCode('招待コード ABC'), { code: null });
  for (const input of ['こんにちは', 'STANDARD', 'ABCD-EFG1', '質問する', '']) assert.equal(parseInviteCode(input), null, input);
});

test('LINEのリンクは、IDも文字もURL用に変換する', () => {
  assert.equal(addFriendUrl('@123abcde'), 'https://line.me/R/ti/p/%40123abcde');
  assert.equal(
    registerUrl('@123abcde', 'ABCDEF23'),
    'https://line.me/R/oaMessage/%40123abcde/?%E6%8B%9B%E5%BE%85%E3%82%B3%E3%83%BC%E3%83%89%20ABCD-EF23',
  );
});

test('期限は日本時間で表示する', () => {
  assert.equal(formatExpiry(new Date('2026-12-24T11:25:00Z')), '12月24日 20:25');
});

const env = { LINE_CHANNEL_ACCESS_TOKEN: 'token' };
const open = (path, deps) => handleInvitePage(new Request(`https://medihomini-line.vercel.app${path}`), env, deps);

test('招待ページには［友だち追加］と［登録する］のボタンと、パソコン用のコードが出る', async () => {
  const line = fakeLine();
  const res = await open('/api/invite?c=ABCDEF23', { fetch: line });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-robots-tag'), 'noindex');
  const html = await res.text();
  assert.ok(html.includes('href="https://line.me/R/ti/p/%40123abcde"'));
  assert.ok(html.includes(`href="${registerUrl('@123abcde', 'ABCDEF23')}"`));
  assert.ok(html.includes('招待コード ABCD-EF23'));
  assert.ok(html.includes('メディホー miniの登録'));

  await open('/api/invite?c=ABCDEF23', { fetch: line });
  assert.equal(line.calls.length, 1, 'アカウント情報は1時間使い回す');
});

test('招待ページ：コードの形がおかしければ400、アカウント情報が取れなければ文字で案内する', async () => {
  assert.equal((await open('/api/invite?c=<script>', { fetch: fakeLine() })).status, 400);
  const res = await open('/api/invite?c=abcd-ef23', { fetch: fakeLine({ failBotInfo: true }), log: () => {} });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('トークに次の文字を送ってください'));
  assert.ok(html.includes('招待コード ABCD-EF23'));
});
