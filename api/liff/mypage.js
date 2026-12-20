import { handleLiffMypage } from '../../lib/liff-mypage.js';

// 会員ページ（会員用のLIFF）。LINE Developersの会員ページ用LIFFのエンドポイントURLに、このページのURLを入れる
export function GET(request) {
  return handleLiffMypage(request, process.env);
}
