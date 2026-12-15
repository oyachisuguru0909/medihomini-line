import { handleWebhook } from '../lib/webhook.js';

// LINE DevelopersのWebhook URLには https://（Vercelのドメイン）/api/webhook を登録する。
export async function POST(request) {
  return handleWebhook(request, process.env);
}

// ブラウザで開いたときの動作確認用。
export function GET() {
  return new Response('medihomini-line webhook is running');
}
