import { handleSignupDone } from '../lib/signup.js';

// Stripeの支払い画面から戻ってくるページ
export function GET(request) {
  return handleSignupDone(request, process.env);
}
