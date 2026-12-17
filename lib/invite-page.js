// 招待リンク（/i/招待コード）を開いたときのページ。
// ①友だち追加 ②［登録する］（トークに招待コードが入った状態で開く）の2つのボタンを出す。
// コードの正しさは、トークに送られたときに確かめる（このページはデータベースを見ない）。
import { getBotInfo } from './line.js';
import { parseInviteCode, formatCode, addFriendUrl, registerUrl, CODE_PREFIX } from './invite.js';

const CACHE_MS = 60 * 60 * 1000;
let botCache = null;

/** テスト用 */
export function resetBotCache() {
  botCache = null;
}

async function botInfo(env, fetchImpl, log) {
  if (botCache && Date.now() - botCache.at < CACHE_MS) return botCache.info;
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) return null;
  try {
    const info = await getBotInfo(env.LINE_CHANNEL_ACCESS_TOKEN, fetchImpl);
    botCache = { at: Date.now(), info };
    return info;
  } catch (err) {
    log(err);
    return null;
  }
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(title, body, status = 200) {
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Noto Sans JP", sans-serif; background: #f5f6f7; color: #1f2328; line-height: 1.7; }
  main { max-width: 440px; margin: 0 auto; padding: 28px 20px 40px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .lead { margin: 0 0 24px; color: #57606a; font-size: 14px; }
  .step { background: #fff; border-radius: 14px; padding: 18px; margin-bottom: 14px; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
  .step p { margin: 0 0 12px; font-size: 15px; }
  .btn { display: block; text-align: center; padding: 14px; border-radius: 10px; background: #06c755; color: #fff; font-weight: 700; text-decoration: none; font-size: 16px; }
  .btn.sub { background: #fff; color: #06c755; border: 2px solid #06c755; }
  .note { font-size: 13px; color: #57606a; margin: 20px 0 0; }
  code { font-size: 15px; background: #fff; padding: 2px 6px; border-radius: 6px; border: 1px solid #d0d7de; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}

export async function handleInvitePage(request, env, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? console.error;
  const code = parseInviteCode(new URL(request.url).searchParams.get('c') ?? '')?.code;
  if (!code) {
    return page(
      'リンクが正しくありません',
      `<h1>リンクが正しくありません</h1>
<p class="lead">招待したかたに、もう一度送ってもらってください。</p>`,
      400,
    );
  }

  const message = `${CODE_PREFIX} ${formatCode(code)}`;
  const info = await botInfo(env, fetchImpl, log);
  const name = escapeHtml(info?.displayName ?? 'メディホー mini');

  if (!info?.basicId) {
    return page(
      `${name}の登録`,
      `<h1>${name}の登録</h1>
<p class="lead">LINEで「${name}」を友だち追加して、トークに次の文字を送ってください。</p>
<div class="step"><p><code>${escapeHtml(message)}</code></p></div>`,
    );
  }

  return page(
    `${name}の登録`,
    `<h1>${name}の登録</h1>
<p class="lead">スマホのLINEで、上から順に押してください。</p>
<div class="step">
  <p>① まず、友だち追加</p>
  <a class="btn sub" href="${escapeHtml(addFriendUrl(info.basicId))}">友だち追加</a>
</div>
<div class="step">
  <p>② トークが開いて招待コードが入るので、そのまま送信</p>
  <a class="btn" href="${escapeHtml(registerUrl(info.basicId, code))}">登録する</a>
</div>
<p class="note">パソコン版のLINEではボタンが使えません。「${name}」のトークに <code>${escapeHtml(message)}</code> と送ってください。</p>`,
  );
}
