// ページから呼ばれる窓口を1つにまとめる（Vercel Hobbyは1回のデプロイで関数12個までのため）。
// /api/app/register（登録）・/api/app/signup（申し込み）・/api/app/admin（カルテ）・/api/app/member（会員ページ）
import { handleRegister } from '../../lib/register.js';
import { handleSignup } from '../../lib/signup.js';
import { handleAdminApi } from '../../lib/admin.js';
import { handleMemberApi } from '../../lib/member-api.js';

export const APP_ACTIONS = {
  register: handleRegister,
  signup: handleSignup,
  admin: handleAdminApi,
  member: handleMemberApi,
};

/** URLの最後の部分で窓口を選ぶ（テストからは env を渡して呼ぶ） */
export function routeAppAction(request, env) {
  const action = new URL(request.url).pathname.replace(/\/+$/, '').split('/').pop();
  const handler = APP_ACTIONS[action];
  return handler ? handler(request, env) : new Response('not found', { status: 404 });
}

// Vercelは2つ目の引数に別のもの（context）を渡すので、環境変数は必ず process.env から取る
export function POST(request) {
  return routeAppAction(request, process.env);
}
