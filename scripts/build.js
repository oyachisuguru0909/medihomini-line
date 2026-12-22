// Vercelのビルド時に動く（vercel.json の buildCommand）。
// 毎回: 規約などのページ（docs/legal/*.md）を public/ に書き出す（/terms /privacy /tokushoho）。LP（docs/lp/index.html）をサイトのトップ（public/index.html）に置く
// 本番のデプロイのときだけ:
// 1. データベースの表を最新の版にそろえる（失敗したらデプロイを止める）
// 2. 会員用リッチメニューを最新にする（画像かボタンが変わったときだけ登録し直す。失敗してもデプロイは止めない）
import { copyFile, readFile } from 'node:fs/promises';
import { buildLegalPages } from '../lib/legal.js';
import { neon } from '@neondatabase/serverless';
import { fromNeon } from '../lib/db.js';
import { migrate } from '../lib/migrate.js';
import { ensureMemberRichMenu } from '../lib/richmenu.js';

const { VERCEL_ENV, DATABASE_URL, LINE_CHANNEL_ACCESS_TOKEN } = process.env;

const legal = await buildLegalPages(new URL('../public/', import.meta.url), new URL('../docs/legal/', import.meta.url));
console.log(`規約などのページを書き出しました（${legal.join(', ')}）`);
// LPの原本は docs/lp/index.html（直すのはそちらだけ。ominas.netからはリンクしない・検索除け。2026-12-22に公開）
await copyFile(new URL('../docs/lp/index.html', import.meta.url), new URL('../public/index.html', import.meta.url));
console.log('LPをサイトのトップに置きました（/）');

if (VERCEL_ENV && VERCEL_ENV !== 'production') {
  console.log(`本番以外のデプロイ（${VERCEL_ENV}）なので、データベースとリッチメニューの更新はしません`);
  process.exit(0);
}
if (!DATABASE_URL) {
  console.warn('DATABASE_URL がないため、データベースの更新を飛ばしました（Neonとつながっているか確認してください）');
  process.exit(0);
}

const db = fromNeon(neon(DATABASE_URL));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function migrateWithRetry() {
  const waits = [0, 3000, 10000]; // データベースが休止から起きるまで待つことがある
  for (let i = 0; i < waits.length; i += 1) {
    if (waits[i]) await sleep(waits[i]);
    try {
      const done = await migrate(db, undefined, console.log);
      console.log(done.length ? `データベースを更新しました（${done.join(', ')}）` : 'データベースは最新です');
      return true;
    } catch (err) {
      console.error(`データベースの更新に失敗しました（${i + 1}回目）:`, err.message);
    }
  }
  return false;
}

async function updateMemberRichMenu() {
  if (VERCEL_ENV !== 'production') {
    console.log('本番のデプロイではないので、会員用リッチメニューは更新しません');
    return;
  }
  if (!LINE_CHANNEL_ACCESS_TOKEN) {
    console.warn('LINE_CHANNEL_ACCESS_TOKEN がないため、会員用リッチメニューの更新を飛ばしました');
    return;
  }
  try {
    const image = await readFile(new URL('../assets/richmenu-member.png', import.meta.url));
    const result = await ensureMemberRichMenu(db, {
      accessToken: LINE_CHANNEL_ACCESS_TOKEN,
      image,
      log: (err) => console.warn('会員用リッチメニュー:', err.message),
    });
    console.log(
      result.created
        ? `会員用リッチメニューを登録しました（${result.richMenuId}、会員${result.linked}人に表示）`
        : '会員用リッチメニューは最新です',
    );
  } catch (err) {
    console.warn('会員用リッチメニューの更新に失敗しました（デプロイは続けます）:', err.message);
  }
}

if (!(await migrateWithRetry())) process.exit(1);
await updateMemberRichMenu();
process.exit(0);
