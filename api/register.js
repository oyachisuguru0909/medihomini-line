import { handleRegister } from '../lib/register.js';

// 登録ページ（LIFF）から呼ばれる。招待の確認と登録
export function POST(request) {
  return handleRegister(request, process.env);
}
