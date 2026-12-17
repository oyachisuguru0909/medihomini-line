// テスト用の部品（本番では使わない）
import { PGlite } from '@electric-sql/pglite';
import { migrate } from '../lib/migrate.js';

/** PGlite（本物と同じPostgresを手元で動かすもの）を、本番と同じ窓口の形にする */
export function fromPglite(pg) {
  return {
    query: async (text, params = []) => (await pg.query(text, params)).rows,
    transaction: (queries) =>
      pg.transaction(async (tx) => {
        const results = [];
        for (const q of queries) results.push((await tx.query(q.text, q.params ?? [])).rows);
        return results;
      }),
  };
}

/** 表をつくったテスト用データベース。reset() で中身を空にする */
export async function createTestDb() {
  const pg = new PGlite();
  const db = fromPglite(pg);
  await migrate(db);
  return {
    pg,
    db,
    reset: () => pg.exec('TRUNCATE invites, line_users, facilities, organizations RESTART IDENTITY CASCADE'),
  };
}

/**
 * LINEのAPIのかわり。呼ばれた内容を calls に残す。
 * profiles: { userId: 表示名 }、failProfile: プロフィール取得を失敗させる
 */
export function fakeLine({ profiles = {}, failProfile = false, botInfo, failBotInfo = false } = {}) {
  const calls = [];
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const call = { url: String(url), path: u.pathname, method: init.method ?? 'GET', init };
    call.body = init.body ? JSON.parse(init.body) : undefined;
    calls.push(call);
    if (u.pathname === '/v2/bot/message/reply') return json({});
    if (u.pathname.startsWith('/v2/bot/profile/')) {
      const id = decodeURIComponent(u.pathname.split('/').pop());
      if (failProfile || !(id in profiles)) return json({ message: 'Not found' }, 404);
      return json({ userId: id, displayName: profiles[id] });
    }
    if (u.pathname === '/v2/bot/info') {
      if (failBotInfo) return json({ message: 'error' }, 500);
      return json(botInfo ?? { userId: 'Ubot', basicId: '@123abcde', displayName: 'メディホー mini' });
    }
    if (u.pathname.startsWith('/v2/bot/user/') && u.pathname.includes('/richmenu')) return json({});
    return json({ message: 'unexpected' }, 404);
  };
  fn.calls = calls;
  fn.replies = () => calls.filter((c) => c.path === '/v2/bot/message/reply').map((c) => c.body.messages);
  return fn;
}
