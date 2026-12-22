// カルテのページ（管理者用のLIFF）。https://liff.line.me/LIFF_ADMIN_ID を開くと、このページが開く。
// パソコンのブラウザでも開ける（LINEでログインする）。動きは public/karte.js。
// LINE DevelopersのLIFF（管理用）のエンドポイントURLに https://（ドメイン）/api/liff/admin を入れる。
import { FIELDS } from './brain/manuscript.js';

const LIFF_ID_RE = /^\d+-[A-Za-z0-9]+$/;

const STYLE = `body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;background:#f5f6f7;color:#1f2328;line-height:1.6}
main{max-width:860px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 12px}h2{font-size:18px;margin:0 0 8px}h3{font-size:15px;margin:16px 0 6px}
.muted{color:#57606a;font-size:13px}.card{background:#fff;border-radius:12px;padding:16px 18px;margin:12px 0;box-shadow:0 1px 2px rgba(0,0,0,.06)}
label{display:block;font-size:13px;color:#57606a;margin:10px 0 4px}input[type=text],input[type=month],input[type=date],input[type=number],select,textarea{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #d0d7de;border-radius:8px;font:inherit;background:#fff}
textarea{min-height:64px;resize:vertical}pre{white-space:pre-wrap;word-break:break-word;background:#f6f8fa;padding:8px 10px;border-radius:8px;font:inherit;font-size:13px;margin:4px 0}.check{display:flex;gap:8px;align-items:center;margin-top:10px}.check input{width:18px;height:18px}
button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid #d0d7de;background:#fff;cursor:pointer}button.primary{background:#06c755;border-color:#06c755;color:#fff;font-weight:700}
button:disabled{opacity:.5;cursor:default}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.grow{flex:1}
details{margin:8px 0}summary{cursor:pointer;color:#0969da;font-size:14px}.item{border-top:1px solid #eaeef2;padding:10px 0}
.badge{display:inline-block;font-size:12px;padding:1px 8px;border-radius:999px;background:#eaeef2;margin-left:6px}
.warn{background:#fff8c5;border-radius:8px;padding:8px 12px;font-size:14px}.bad{background:#ffebe9;border-radius:8px;padding:8px 12px;font-size:14px}
.field{margin:12px 0}.field textarea{min-height:90px;font-size:13px}iframe{width:100%;height:520px;border:1px solid #d0d7de;border-radius:8px;background:#fff}
#toast{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);background:#1f2328;color:#fff;padding:10px 16px;border-radius:10px;font-size:14px;max-width:90%}
#toast.bad{background:#cf222e}[hidden]{display:none!important}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:0 10px}
table.metrics{border-collapse:collapse;width:100%;font-size:13px;margin:6px 0}table.metrics th,table.metrics td{border-bottom:1px solid #eaeef2;padding:4px 6px;text-align:right;white-space:nowrap}
table.metrics th:first-child,table.metrics td:first-child{text-align:left}.scroll{overflow-x:auto}`;

export function handleLiffAdminPage(request, env) {
  const liffId = env.LIFF_ADMIN_ID;
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
  if (!liffId || !LIFF_ID_RE.test(liffId)) {
    return new Response('<!doctype html><meta charset="utf-8"><p>カルテのページの準備中です（LIFF_ADMIN_IDの設定待ち）。</p>', { status: 503, headers });
  }
  const config = { liffId, fields: FIELDS.map(({ key, label }) => ({ key, label })) };
  const version = (env.VERCEL_GIT_COMMIT_SHA ?? 'dev').slice(0, 7);
  return new Response(
    `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>カルテ（メディホー mini 管理）</title>
<style>${STYLE}</style>
<script charset="utf-8" src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
</head>
<body><main>
<h1>カルテ</h1>
<p id="status" class="muted">読み込み中です…</p>
<div id="result"></div>
<div id="app" hidden></div>
<div id="toast" hidden></div>
</main>
<script>window.KARTE_CONFIG = ${JSON.stringify(config).replace(/</g, '\\u003c')};</script>
<script src="/karte.js?v=${version}"></script>
</body></html>`,
    { headers },
  );
}
