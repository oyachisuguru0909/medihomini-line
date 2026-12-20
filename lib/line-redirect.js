// 友だち追加のリンク。GET /line（vercel.json で /api/liff/line に回す）
// このLINE公式アカウントのベーシックIDをLINEに聞いて、友だち追加（トーク）のページへ移す。IDを手で書かずに済む。
// LP・Xの投稿・名刺などには https://（ドメイン）/line を載せる。
import { officialChatUrl } from './register.js';

export async function handleLineRedirect(request, env, deps = {}) {
  const url = env.LINE_CHANNEL_ACCESS_TOKEN ? await officialChatUrl(env, deps.fetch ?? fetch, deps.log ?? console.error) : null;
  if (!url) {
    return new Response('<!doctype html><meta charset="utf-8"><p>ただいま友だち追加のリンクを準備しています。少し時間をおいて、もう一度お試しください。</p>', {
      status: 503,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  return new Response(null, { status: 302, headers: { location: url, 'cache-control': 'public, max-age=300' } });
}
