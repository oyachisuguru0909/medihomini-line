// 申し込みページ（LIFF）。https://liff.line.me/LIFF_SIGNUP_ID を開くと、LINEの中でこのページが開く。
// 申し込み内容を見せて、［お支払いへ進む］でStripeの支払い画面へ。
// LINE DevelopersのLIFF（申し込み用）のエンドポイントURLに https://（ドメイン）/api/liff/signup を入れる。

const LIFF_ID_RE = /^\d+-[A-Za-z0-9]+$/;

function script(liffId) {
  return `
const LIFF_ID = ${JSON.stringify(liffId)};
const $ = (id) => document.getElementById(id);
function show(id, message) {
  for (const s of ['loading', 'confirm', 'error']) $(s).hidden = s !== id;
  if (message !== undefined) $(id + '-text').textContent = message;
}
const FAILED = 'うまく読み込めませんでした。LINEで申し込みのリンクを開き直してください。';
async function main() {
  await liff.init({ liffId: LIFF_ID });
  if (!liff.isLoggedIn()) { liff.login({ redirectUri: location.href }); return; }
  show('confirm');
  $('pay').onclick = async () => {
    $('pay').disabled = true;
    $('pay').textContent = '支払い画面を開いています…';
    const res = await fetch('/api/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken: liff.getIDToken() }),
    });
    const r = await res.json().catch(() => ({ ok: false }));
    if (r.ok && r.url) { location.href = r.url; return; }
    show('error', r.message || FAILED);
  };
}
main().catch(() => show('error', FAILED));
`;
}

export function handleLiffSignupPage(request, env) {
  const liffId = env.LIFF_SIGNUP_ID;
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
  if (!liffId || !LIFF_ID_RE.test(liffId)) {
    return new Response('<!doctype html><meta charset="utf-8"><p>申し込みページの準備中です（LIFF_SIGNUP_IDの設定待ち）。</p>', { status: 503, headers });
  }
  return new Response(
    `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>メディホー miniのお申し込み</title>
<style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;background:#f5f6f7;color:#1f2328;line-height:1.7}
main{max-width:440px;margin:0 auto;padding:32px 20px 40px}h1{font-size:20px;margin:0 0 16px}
.card{background:#fff;border-radius:14px;padding:20px;box-shadow:0 1px 2px rgba(0,0,0,.06)}
table{width:100%;border-collapse:collapse;margin:0 0 12px;font-size:15px}td{padding:6px 0;border-bottom:1px solid #eaeef2}td:last-child{text-align:right;white-space:nowrap}
.total{font-weight:700;font-size:16px}.muted{color:#57606a;font-size:13px;margin:8px 0 16px}
.btn{display:block;width:100%;box-sizing:border-box;padding:15px;border:0;border-radius:10px;background:#06c755;color:#fff;font-weight:700;font-size:17px}
.btn:disabled{opacity:.6}[hidden]{display:none!important}
</style>
<script charset="utf-8" src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
</head>
<body><main>
<h1>メディホー miniのお申し込み</h1>
<div class="card">
  <div id="loading"><p class="muted">読み込み中です…</p></div>
  <div id="confirm" hidden>
    <table>
      <tr><td>月額（ジョブメドレーの運用）</td><td>9,800円（税別）</td></tr>
      <tr><td>着手金（打ち合わせと原稿づくり・初回のみ）</td><td>30,000円（税別）</td></tr>
      <tr class="total"><td>初回のお支払い</td><td>43,780円（税込）</td></tr>
      <tr><td>2か月目から</td><td>毎月10,780円（税込）</td></tr>
    </table>
    <p class="muted">カード払い・12か月契約です（途中での解約はできません）。次の画面で、法人名と事業所名も入力します。</p>
    <button id="pay" class="btn" type="button">お支払いへ進む</button>
  </div>
  <div id="error" hidden><p id="error-text"></p></div>
</div>
</main>
<script>${script(liffId)}</script>
</body></html>`,
    { headers },
  );
}
