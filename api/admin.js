import { handleAdminApi } from '../lib/admin.js';

// カルテのページ（管理者用）から呼ばれる窓口。原稿づくりは返事のあとも後ろで動くので、長めに動けるようにしてある（vercel.json）
export function POST(request) {
  return handleAdminApi(request, process.env);
}
