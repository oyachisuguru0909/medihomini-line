import { handleInvitePage } from '../lib/invite-page.js';

// 招待リンク https://（ドメイン）/i/招待コード は、vercel.json でここに回している
export function GET(request) {
  return handleInvitePage(request, process.env);
}
