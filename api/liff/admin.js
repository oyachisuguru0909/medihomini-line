import { handleLiffAdminPage } from '../../lib/liff-admin-page.js';

// カルテのページ（管理者用のLIFF）。LINE Developersの管理用LIFFのエンドポイントURLに、このページのURLを入れる
export function GET(request) {
  return handleLiffAdminPage(request, process.env);
}
