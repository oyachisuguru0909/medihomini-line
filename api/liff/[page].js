// LINEの中で開くページ（LIFF）の入口を1つにまとめる（Vercel Hobbyは1回のデプロイで関数12個までのため）。
// URLは変えない：/api/liff/register（登録）・/api/liff/signup（申し込み）・/api/liff/admin（カルテ）・/api/liff/mypage（会員ページ）
// /api/liff/line（＝/line）は、LINE公式アカウントの友だち追加のページへ移すだけ
import { handleLiffPage } from '../../lib/liff-page.js';
import { handleLiffSignupPage } from '../../lib/liff-signup-page.js';
import { handleLiffAdminPage } from '../../lib/liff-admin-page.js';
import { handleLiffMypage } from '../../lib/liff-mypage.js';
import { handleLineRedirect } from '../../lib/line-redirect.js';

export const LIFF_PAGES = {
  register: handleLiffPage,
  signup: handleLiffSignupPage,
  admin: handleLiffAdminPage,
  mypage: handleLiffMypage,
  line: handleLineRedirect,
};

/** URLの最後の部分でページを選ぶ（テストからは env を渡して呼ぶ） */
export function routeLiffPage(request, env) {
  const page = new URL(request.url).pathname.replace(/\/+$/, '').split('/').pop();
  const handler = LIFF_PAGES[page];
  return handler ? handler(request, env) : new Response('not found', { status: 404 });
}

// Vercelは2つ目の引数に別のもの（context）を渡すので、環境変数は必ず process.env から取る
export function GET(request) {
  return routeLiffPage(request, process.env);
}
