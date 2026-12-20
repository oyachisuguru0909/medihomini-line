import { handleCard } from '../lib/card.js';

// LINEの［カードを変更する］から開く。合言葉を確かめて、Stripeのカード変更ページへ移す
export function GET(request) {
  return handleCard(request, process.env);
}
