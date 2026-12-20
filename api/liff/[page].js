// LINEの中で開くページ（LIFF）の入口を1つにまとめる（Vercel Hobbyは1回のデプロイで関数12個までのため）。
// URLは変えない：/api/liff/register（登録）・/api/liff/signup（申し込み）・/api/liff/admin（カルテ）・/api/liff/mypage（会員ページ）
import { handleLiffPage } from '../../lib/liff-page.js';
import { handleLiffSignupPage } from '../../lib/liff-signup-page.js';
import { handleLiffAdminPage } from '../../lib/liff-admin-page.js';
import { handleLiffMypage } from '../../lib/liff-mypage.js';

export const LIFF_PAGES = {
  register: handleLiffPage,
  signup: handleLiffSignupPage,
  admin: handleLiffAdminPage,
  mypage: handleLiffMypage,
};

export function GET(request, env = process.env) {
  const page = new URL(request.url).pathname.replace(/\/+$/, '').split('/').pop();
  const handler = LIFF_PAGES[page];
  return handler ? handler(request, env) : new Response('not found', { status: 404 });
}
