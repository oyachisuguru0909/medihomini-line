// 会員ページ（会員用のLIFF）。https://liff.line.me/LIFF_MYPAGE_ID を開くと、このページが開く。動きは public/mypage.js。
// LINE Developersの会員ページ用LIFFのエンドポイントURLに https://（ドメイン）/api/liff/mypage を入れる。
import { FIELDS } from './brain/manuscript.js';

const LIFF_ID_RE = /^\d+-[A-Za-z0-9]+$/;

const STYLE = `body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;background:#f5f6f7;color:#1f2328;line-height:1.7}
main{max-width:560px;margin:0 auto;padding:20px 16px 48px}h1{font-size:20px;margin:0 0 12px}h2{font-size:16px;margin:0 0 8px}
.card{background:#fff;border-radius:14px;padding:16px 18px;margin:12px 0;box-shadow:0 1px 2px rgba(0,0,0,.06)}
.muted{color:#57606a;font-size:13px}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.grow{flex:1}
.item{border-top:1px solid #eaeef2;padding:10px 0}.item:first-of-type{border-top:0}
.badge{display:inline-block;font-size:12px;padding:1px 8px;border-radius:999px;background:#eaeef2;margin-left:6px}
.ok{color:#1a7f37;font-weight:700;margin:0}.ok:empty{display:none}ol,ul{margin:4px 0 8px;padding-left:22px}
.btn{display:block;width:100%;box-sizing:border-box;text-align:center;padding:13px;border-radius:10px;border:1px solid #06c755;background:#fff;color:#06c755;font-weight:700;font-size:15px;text-decoration:none;margin-top:10px;cursor:pointer}
.btn.primary{background:#06c755;color:#fff}.small{padding:6px 12px;font-size:13px;width:auto;display:inline-block;margin:0}
dl{margin:0}dt{font-size:13px;color:#57606a;margin-top:8px}dd{margin:0}
.field{margin:14px 0}.field .text{white-space:pre-wrap;font-size:14px;background:#f6f8fa;border-radius:8px;padding:10px 12px}
iframe{width:100%;height:480px;border:1px solid #d0d7de;border-radius:8px;background:#fff}a{color:#0969da}[hidden]{display:none!important}
table{border-collapse:collapse;width:100%;font-size:13px;margin:6px 0}th,td{border-bottom:1px solid #eaeef2;padding:5px 6px;text-align:right;white-space:nowrap}
th:first-child,td:first-child{text-align:left;white-space:normal}.scroll{overflow-x:auto}.up{color:#1a7f37}.down{color:#cf222e}
.point{margin:10px 0}.point b{display:block;font-size:14px}.point p{margin:2px 0 0;font-size:14px}h3{font-size:14px;margin:16px 0 4px}`;

export function handleLiffMypage(request, env) {
  const liffId = env.LIFF_MYPAGE_ID;
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
  if (!liffId || !LIFF_ID_RE.test(liffId)) {
    return new Response('<!doctype html><meta charset="utf-8"><p>会員ページの準備中です。</p>', { status: 503, headers });
  }
  const config = { liffId, fields: FIELDS.map(({ key, label }) => ({ key, label })) };
  const version = (env.VERCEL_GIT_COMMIT_SHA ?? 'dev').slice(0, 7);
  return new Response(
    `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>会員ページ｜メディホー mini</title>
<style>${STYLE}</style>
<script charset="utf-8" src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
</head>
<body><main>
<h1>会員ページ</h1>
<p id="status" class="muted">読み込み中です…</p>
<div id="report"></div>
<div id="app" hidden></div>
</main>
<script>window.MYPAGE_CONFIG = ${JSON.stringify(config).replace(/</g, '\\u003c')};</script>
<script src="/mypage.js?v=${version}"></script>
</body></html>`,
    { headers },
  );
}
