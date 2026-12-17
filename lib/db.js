import { neon } from '@neondatabase/serverless';

/**
 * データベースの窓口をそろえる（本番はNeon、テストはPGlite）。
 * - query(文, 値) … 行の配列を返す。値は $1, $2 … で渡す（文に直接つなげない）
 * - transaction([{ text, params }]) … 全部成功か、全部取り消し
 */
export function fromNeon(sql) {
  return {
    query: (text, params = []) => sql.query(text, params),
    transaction: (queries) => sql.transaction(queries.map((q) => sql.query(q.text, q.params ?? []))),
  };
}

let cached = null;

/** 環境変数 DATABASE_URL（VercelとNeonをつないだときに自動で入る）から窓口をつくる。なければ null。 */
export function getDb(env) {
  const url = env.DATABASE_URL;
  if (!url) return null;
  if (cached?.url !== url) cached = { url, db: fromNeon(neon(url)) };
  return cached.db;
}
