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
    reset: () =>
      pg.exec(
        'TRUNCATE brain_jobs, manuscripts, staff_voices, job_postings, invites, line_users, facilities, organizations, settings RESTART IDENTITY CASCADE',
      ),
  };
}

/**
 * LINEのAPIのかわり。呼ばれた内容を calls に残す。
 * profiles: { userId: 表示名 }、failProfile: プロフィール取得を失敗させる
 */
export function fakeLine({ profiles = {}, failProfile = false, botInfo, failBotInfo = false, richMenus = new Set(), failUpload = false } = {}) {
  const calls = [];
  let richMenuSeq = richMenus.size;
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const call = { url: String(url), path: u.pathname, method: init.method ?? 'GET', init };
    const contentType = String(init.headers?.['Content-Type'] ?? '');
    if (!init.body) call.body = undefined;
    else if (contentType.includes('json')) call.body = JSON.parse(init.body);
    else if (contentType.startsWith('image/')) call.body = { bytes: init.body.length };
    else call.body = Object.fromEntries(new URLSearchParams(init.body));
    calls.push(call);
    // リッチメニュー（つくる・画像・確認・削除・まとめて表示）
    const rm = u.pathname.match(/^\/v2\/bot\/richmenu(?:\/([^/]+))?(\/content)?$/);
    if (rm && u.pathname !== '/v2/bot/richmenu/bulk/link') {
      const [, id, content] = rm;
      if (!id && call.method === 'POST') {
        const newId = `richmenu-${++richMenuSeq}`;
        richMenus.add(newId);
        return json({ richMenuId: newId });
      }
      if (content) return failUpload ? json({ message: 'bad image' }, 400) : json({});
      if (call.method === 'GET') return richMenus.has(id) ? json({ richMenuId: id }) : json({ message: 'not found' }, 404);
      if (call.method === 'DELETE') {
        richMenus.delete(id);
        return json({});
      }
    }
    if (u.pathname === '/v2/bot/richmenu/bulk/link') return new Response(null, { status: 202 });
    if (u.pathname === '/v2/bot/message/reply' || u.pathname === '/v2/bot/message/push') return json({});
    if (u.pathname === '/oauth2/v2.1/verify') {
      // にせのIDトークンは「id-ユーザーID」。それ以外は本物でない扱い
      const userId = call.body.id_token?.startsWith('id-') ? call.body.id_token.slice(3) : null;
      if (!userId) return json({ error: 'invalid_request', error_description: 'Invalid IdToken.' }, 400);
      return json({ iss: 'https://access.line.me', sub: userId, aud: call.body.client_id, name: profiles[userId] });
    }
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
  fn.richMenus = richMenus;
  fn.pushes = () => calls.filter((c) => c.path === '/v2/bot/message/push').map((c) => c.body);
  return fn;
}
