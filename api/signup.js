import { handleSignup } from '../lib/signup.js';

// 申し込みページから呼ばれる。Stripeの支払い画面をつくって、そのURLを返す
export function POST(request) {
  return handleSignup(request, process.env);
}
