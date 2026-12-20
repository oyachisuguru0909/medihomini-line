// 登録ページ（LIFF）。招待リンク https://liff.line.me/LIFF_ID?t=合言葉 を開くと、LINEの中でこのページが開く。
// 「〇〇の担当者として登録します」と［登録する］ボタンを出し、押されたら /api/app/register で登録する。
// LINE Developersで、このページのURL（https://（ドメイン）/api/liff/register）をLIFFのエンドポイントにする。

const LIFF_ID_RE = /^\d+-[A-Za-z0-9]+$/;

const STYLE = `
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Noto Sans JP", sans-serif; background: #f5f6f7; color: #1f2328; line-height: 1.7; }
  main { max-width: 440px; margin: 0 auto; padding: 32px 20px 40px; }
  h1 { font-size: 20px; margin: 0 0 16px; }
  .card { background: #fff; border-radius: 14px; padding: 20px; box-shadow: 0 1px 2px rgba(0,0,0,.06); }
  .card p { margin: 0 0 16px; font-size: 16px; }
  .btn { display: block; width: 100%; box-sizing: border-box; text-align: center; padding: 15px; border: 0; border-radius: 10px; background: #06c755; color: #fff; font-weight: 700; font-size: 17px; text-decoration: none; }
  .btn:disabled { opacity: .5; }
  .muted { color: #57606a; font-size: 14px; }
  [hidden] { display: none !important; }
`;

function script(liffId) {
  return `
const LIFF_ID = ${JSON.stringify(liffId)};
const $ = (id) => document.getElementById(id);

function show(id, message) {
  for (const s of ['loading', 'confirm', 'done', 'error']) $(s).hidden = s !== id;
  if (message !== undefined) $(id + '-text').textContent = message;
}

// 招待リンクの ?t= は、LIFFの最初の転送では liff.state の中に入っている
function readToken() {
  const params = new URLSearchParams(location.search);
  if (params.get('t')) return params.get('t');
  const state = params.get('liff.state');
  if (!state) return null;
  const query = state.includes('?') ? state.slice(state.indexOf('?') + 1) : state;
  return new URLSearchParams(query).get('t');
}

async function callApi(body) {
  const res = await fetch('/api/app/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json().catch(() => ({ ok: false }));
}

function done(r) {
  show('done', r.already
    ? '「' + r.organizationName + '」の' + r.role + 'として、すでに登録されています。'
    : '「' + r.organizationName + '」の' + r.role + 'として登録しました。');
  if (r.chatUrl) { $('chat').href = r.chatUrl; $('chat').hidden = false; }
}

const FAILED = 'うまく読み込めませんでした。LINEで招待リンクを開き直してください。';

// パソコンのブラウザでは、LINEログインの期限（IDトークン）が切れたまま残ることがある。切れていたらログインし直す
function needsLogin() {
  const exp = liff.isLoggedIn() ? (liff.getDecodedIDToken() || {}).exp : null;
  if (exp && exp * 1000 > Date.now() + 60000) return false;
  if (liff.isInClient()) return false;
  if (liff.isLoggedIn()) liff.logout();
  liff.login({ redirectUri: location.href });
  return true;
}
async function main() {
  const firstToken = readToken();
  await liff.init({ liffId: LIFF_ID });
  if (needsLogin()) return;
  const t = readToken() || firstToken;
  if (!t) return show('error', 'リンクが正しくありません。招待した方に、もう一度送ってもらってください。');
  const idToken = liff.getIDToken();
  const preview = await callApi({ t, idToken, preview: true });
  if (!preview.ok) return show('error', preview.message || FAILED);
  if (preview.already) return done(preview);
  show('confirm', '「' + preview.organizationName + '」の' + preview.role + 'として登録します。');
  $('register').onclick = async () => {
    $('register').disabled = true;
    const r = await callApi({ t, idToken });
    if (r.ok) done(r); else show('error', r.message || FAILED);
  };
}

main().catch(() => show('error', FAILED));
`;
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}

export function handleLiffPage(request, env) {
  const liffId = env.LIFF_ID;
  if (!liffId || !LIFF_ID_RE.test(liffId)) {
    return html('<!doctype html><meta charset="utf-8"><p>登録ページの準備中です（LIFF_IDの設定待ち）。</p>', 503);
  }
  return html(`<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>メディホー miniの登録</title>
<style>${STYLE}</style>
<script charset="utf-8" src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
</head>
<body><main>
<h1>メディホー miniの登録</h1>
<div class="card">
  <div id="loading"><p class="muted">読み込み中です…</p></div>
  <div id="confirm" hidden>
    <p id="confirm-text"></p>
    <button id="register" class="btn" type="button">登録する</button>
  </div>
  <div id="done" hidden>
    <p id="done-text"></p>
    <a id="chat" class="btn" hidden>トークを開く</a>
    <p class="muted">このあとは、トークの下のメニューからご利用ください。</p>
  </div>
  <div id="error" hidden><p id="error-text"></p></div>
</div>
</main>
<script>${script(liffId)}</script>
</body>
</html>`);
}
