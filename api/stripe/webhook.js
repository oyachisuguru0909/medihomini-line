import { handleStripeWebhook } from '../../lib/stripe-webhook.js';

// Stripeからの通知（支払い完了・支払い失敗・解約）
export function POST(request) {
  return handleStripeWebhook(request, process.env);
}
