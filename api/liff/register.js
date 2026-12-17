import { handleLiffPage } from '../../lib/liff-page.js';

// 登録ページ（LIFF）。LINE DevelopersのLIFFのエンドポイントURLに、このページのURLを入れる
export function GET(request) {
  return handleLiffPage(request, process.env);
}
