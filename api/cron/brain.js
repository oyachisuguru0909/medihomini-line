import { handleBrainCron } from '../../lib/cron.js';

// 定期実行（vercel.json の crons）。バッチに出した頭脳の仕事が終わっていれば受け取って、LINEで知らせる
export function GET(request) {
  return handleBrainCron(request, process.env);
}
