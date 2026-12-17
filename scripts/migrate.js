// Vercelのビルド時に動く（vercel.json の buildCommand）。
// 本番のデプロイのときだけ、データベースの表を最新の版にそろえる。
import { neon } from '@neondatabase/serverless';
import { fromNeon } from '../lib/db.js';
import { migrate } from '../lib/migrate.js';

const { VERCEL_ENV, DATABASE_URL } = process.env;

if (VERCEL_ENV && VERCEL_ENV !== 'production') {
  console.log(`本番以外のデプロイ（${VERCEL_ENV}）なので、データベースの更新はしません`);
  process.exit(0);
}
if (!DATABASE_URL) {
  console.warn('DATABASE_URL がないため、データベースの更新を飛ばしました（Neonとつながっているか確認してください）');
  process.exit(0);
}

const db = fromNeon(neon(DATABASE_URL));
const waits = [0, 3000, 10000]; // データベースが休止から起きるまで待つことがある

for (let i = 0; i < waits.length; i++) {
  if (waits[i]) await new Promise((resolve) => setTimeout(resolve, waits[i]));
  try {
    const done = await migrate(db, undefined, console.log);
    console.log(done.length ? `データベースを更新しました（${done.join(', ')}）` : 'データベースは最新です');
    process.exit(0);
  } catch (err) {
    console.error(`データベースの更新に失敗しました（${i + 1}回目）:`, err.message);
  }
}
process.exit(1);
