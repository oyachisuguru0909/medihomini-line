import { handleLiffSignupPage } from '../../lib/liff-signup-page.js';

// 申し込みページ（LIFF）。LINE Developersの申し込み用LIFFのエンドポイントURLに、このページのURLを入れる
export function GET(request) {
  return handleLiffSignupPage(request, process.env);
}
