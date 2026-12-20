import { handleMemberApi } from '../lib/member-api.js';

// 会員ページ（LIFF）から呼ばれる窓口
export function POST(request) {
  return handleMemberApi(request, process.env);
}
