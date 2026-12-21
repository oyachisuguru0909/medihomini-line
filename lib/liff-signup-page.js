// 申し込みページ（LIFF）。https://liff.line.me/LIFF_SIGNUP_ID を開くと、LINEの中でこのページが開く。
// 支払い方（毎月払い／1年分まとめて払い）を選んでもらい、料金と大事な条件を見せ、
// 利用規約とプライバシーポリシーへの同意（チェック）を取ってから、Stripeの支払い画面へ。
// LINE DevelopersのLIFF（申し込み用）のエンドポイントURLに https://（ドメイン）/api/liff/signup を入れる。
import { TERMS_VERSION } from './legal.js';

const LIFF_ID_RE = /^\d+-[A-Za-z0-9]+$/;

function script(liffId) {
  return `
const LIFF_ID = ${JSON.stringify(liffId)};
const TERMS_VERSION = ${JSON.stringify(TERMS_VERSION)};
const $ = (id) => document.getElementById(id);
function show(id, message) {
  for (const s of ['loading', 'confirm', 'error']) $(s).hidden = s !== id;
  if (message !== undefined) $(id + '-text').textContent = message;
}
const FAILED = 'うまく読み込めませんでした。LINEで申し込みのリンクを開き直してください。';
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
  await liff.init({ liffId: LIFF_ID });
  if (needsLogin()) return;
  show('confirm');
  $('agree').onchange = () => { $('pay').disabled = !$('agree').checked; };
  $('pay').onclick = async () => {
    if (!$('agree').checked) return;
    if (needsLogin()) return; // 開いたまま時間がたって期限が切れていたら、ログインし直す
    $('pay').disabled = true;
    $('pay').textContent = '支払い画面を開いています…';
    const res = await fetch('/api/app/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken: liff.getIDToken(), agreed: true, termsVersion: TERMS_VERSION, plan: (document.querySelector('input[name=plan]:checked') || {}).value || 'monthly' }),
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
.btn:disabled{opacity:.45}[hidden]{display:none!important}
ul.terms{margin:0 0 16px;padding-left:1.3em;font-size:14px}ul.terms li{margin:4px 0}
.agree{display:flex;gap:10px;align-items:flex-start;margin:0 0 16px;font-size:15px}.agree input{width:22px;height:22px;margin:2px 0 0;flex:none}
a{color:#0969da}.links{text-align:center;font-size:13px;margin:14px 0 0}
.plans{display:grid;gap:10px;margin:0 0 16px}.plan{display:flex;gap:10px;align-items:flex-start;border:2px solid #d0d7de;border-radius:12px;padding:12px 14px;cursor:pointer}
.plan input{width:20px;height:20px;margin:3px 0 0;flex:none;accent-color:#06c755}.plan:has(input:checked){border-color:#06c755;background:#f2fcf6}
.plan b{display:block;font-size:16px}.plan .price{font-size:18px;font-weight:800;margin:2px 0}.plan small{display:block;color:#57606a;font-size:12.5px;line-height:1.6}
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
    </table>
    <p class="muted" style="margin:0 0 8px">お支払い方を選んでください</p>
    <div class="plans">
      <label class="plan"><input type="radio" name="plan" value="monthly" checked><span><b>毎月払い</b><span class="price">初回 43,780円（税込）</span><small>初月分10,780円＋着手金33,000円。2か月目から、毎月10,780円（税込）を契約日と同じ日に引き落とします。</small></span></label>
      <label class="plan"><input type="radio" name="plan" value="annual"><span><b>1年分まとめて払い</b><span class="price">初回 162,360円（税込）</span><small>12か月分129,360円＋着手金33,000円。対応するカードなら、カード会社の分割払い・リボ払いを選べます（手数料はカード会社の定めによります。法人カード・Amex・デビットカードは一括払いのみ）。13か月目から、毎月10,780円（税込）を引き落とします。</small></span></label>
    </div>
    <ul class="terms">
      <li>契約期間は12か月です。途中で解約することはできません。</li>
      <li>13か月目からは1か月ごとの自動更新です。ご登録のカードで毎月10,780円（税込）を自動でお支払いいただき、申し出た月の終わりで解約できます。12か月の満了の30日前に、LINEでお知らせします。</li>
      <li>応募数や採用数を保証するサービスではありません。</li>
      <li>求人は、事業所さまが内容を確かめてから反映します。求人の内容の責任は、事業所さまにあります。</li>
      <li>打ち合わせの日程は、お支払いのあとLINEでご連絡します。</li>
    </ul>
    <label class="agree"><input type="checkbox" id="agree"><span><a href="/terms">利用規約</a>と<a href="/privacy">プライバシーポリシー</a>を読み、同意します</span></label>
    <button id="pay" class="btn" type="button" disabled>同意してお支払いへ進む</button>
    <p class="muted">次の画面（Stripe）で、法人名・事業所名・電話番号とカードを入力します。1年分まとめて払いで分割にする場合は、カード番号を入れたあとに出る支払い回数から選んでください。</p>
    <p class="links"><a href="/tokushoho">特定商取引法に基づく表記</a></p>
  </div>
  <div id="error" hidden><p id="error-text"></p></div>
</div>
</main>
<script>${script(liffId)}</script>
</body></html>`,
    { headers },
  );
}
