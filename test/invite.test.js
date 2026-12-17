import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateToken, TOKEN_RE, inviteUrl, chatUrl, shareUrl, formatExpiry, inviteShareText } from '../lib/invite.js';
import { handleLiffPage } from '../lib/liff-page.js';
import { loginChannelId } from '../lib/register.js';

test('招待リンクの合言葉は22文字で、毎回ちがう', () => {
  const tokens = new Set(Array.from({ length: 200 }, generateToken));
  assert.equal(tokens.size, 200);
  for (const t of tokens) assert.match(t, TOKEN_RE);
});

test('招待リンクはLINEの中で登録ページが開くリンク。トークのリンクはIDをURL用に変換する', () => {
  assert.equal(inviteUrl('1657000000-AbCdEfGh', 'tok_EN-1'), 'https://liff.line.me/1657000000-AbCdEfGh?t=tok_EN-1');
  assert.equal(chatUrl('@123abcde'), 'https://line.me/R/ti/p/%40123abcde');
});

test('期限は日本時間で表示する', () => {
  assert.equal(formatExpiry(new Date('2026-12-24T11:25:00Z')), '12月24日 20:25');
});

test('案内文にコードは出さず、［登録する］を押すだけと書く。［LINEで送る］のリンクはLINEの上限1000文字に収まる', () => {
  const share = inviteShareText({
    role: 'staff',
    organizationName: '社会福祉法人テスト福祉会',
    url: inviteUrl('1657000000-AbCdEfGh', generateToken()),
    expiry: '12月24日 20:25',
  });
  assert.match(share, /［登録する］を押してください/);
  assert.doesNotMatch(share, /コード/);
  assert.ok(shareUrl(share).length <= 1000, String(shareUrl(share).length));
});

test('LINEログインのチャネルIDは、LIFF IDの前半から取る（別に指定もできる）', () => {
  assert.equal(loginChannelId({ LIFF_ID: '1657000000-AbCdEfGh' }), '1657000000');
  assert.equal(loginChannelId({ LIFF_ID: '1657000000-AbCdEfGh', LINE_LOGIN_CHANNEL_ID: '42' }), '42');
  assert.equal(loginChannelId({}), null);
});

test('登録ページはLIFF IDを入れて返し、設定がないときは準備中と出す', async () => {
  const ok = handleLiffPage(new Request('https://x/api/liff/register'), { LIFF_ID: '1657000000-AbCdEfGh' });
  assert.equal(ok.status, 200);
  const html = await ok.text();
  assert.ok(html.includes('const LIFF_ID = "1657000000-AbCdEfGh";'));
  assert.ok(html.includes('https://static.line-scdn.net/liff/edge/2/sdk.js'));
  assert.ok(html.includes('>登録する</button>'));

  assert.equal(handleLiffPage(new Request('https://x/'), {}).status, 503);
  const bad = handleLiffPage(new Request('https://x/'), { LIFF_ID: '"</script><script>alert(1)' });
  assert.equal(bad.status, 503, '形のおかしいLIFF IDはページに入れない');
});
