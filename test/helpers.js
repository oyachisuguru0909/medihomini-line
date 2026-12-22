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
        'TRUNCATE scout_strategies, scout_drafts, consult_messages, consult_sessions, request_drafts, member_requests, job_metrics, weekly_reports, monthly_runs, card_links, revision_requests, brain_jobs, manuscripts, staff_voices, job_postings, invites, line_users, facilities, organizations, settings RESTART IDENTITY CASCADE',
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
    if (u.pathname === '/v2/bot/chat/loading/start') return new Response(null, { status: 202 });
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

/**
 * Claude API（Message Batches API）のにせもの。
 * answer(params, customId) が結果（succeeded() など）を返す。endedAfterChecks 回目の状態確認で「終わった」にする
 */
export function fakeBatches({ answer, endedAfterChecks = 1, createStatus = 200 } = {}) {
  const batches = new Map();
  const calls = [];
  let seq = 0;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path: u.pathname, method, body, headers: init.headers });
    if (u.pathname === '/v1/messages/batches' && method === 'POST') {
      if (createStatus !== 200) return json({ error: { type: 'invalid_request_error', message: 'bad request' } }, createStatus);
      const id = `msgbatch_${++seq}`;
      batches.set(id, { requests: body.requests, checks: 0 });
      return json({ id, type: 'message_batch', processing_status: 'in_progress' });
    }
    const m = u.pathname.match(/^\/v1\/messages\/batches\/([^/]+)(\/results)?$/);
    if (m && batches.has(m[1])) {
      const b = batches.get(m[1]);
      if (m[2]) return new Response(`${b.requests.map((r) => JSON.stringify({ custom_id: r.custom_id, result: answer(r.params, r.custom_id) })).join('\n')}\n`);
      b.checks += 1;
      return json({ id: m[1], processing_status: b.checks >= endedAfterChecks ? 'ended' : 'in_progress' });
    }
    return json({ error: { type: 'not_found_error', message: 'not found' } }, 404);
  };
  fn.calls = calls;
  fn.batches = batches;
  fn.created = () => calls.filter((c) => c.path === '/v1/messages/batches' && c.method === 'POST').map((c) => c.body.requests[0]);
  return fn;
}

/** バッチの「成功」の結果（考えた部分のあとに本文） */
export const succeeded = (text, model = 'claude-opus-5-5') => ({
  type: 'succeeded',
  message: { model, stop_reason: 'end_turn', usage: { output_tokens: 10 }, content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text }] },
});

/** LINE・Claude・Stripe のにせものを、行き先で振り分ける */
export function routeFetch({ line, claude, stripe }) {
  const fn = async (url, init = {}) => {
    const host = new URL(url).host;
    if (host === 'api.anthropic.com' && claude) return claude(url, init);
    if (host === 'api.stripe.com' && stripe) return stripe(url, init);
    return line(url, init);
  };
  fn.line = line;
  fn.claude = claude;
  fn.stripe = stripe;
  return fn;
}
