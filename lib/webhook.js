import { verifySignature, replyMessage, getProfile, linkRichMenu, unlinkRichMenu } from './line.js';
import { handleEvent, TEXTS } from './handler.js';
import { getDb } from './db.js';

/**
 * LINEのWebhookを受け取り、返事を送る。
 * LINEは200が返らないと失敗扱いにするため、処理や返事の送信に失敗しても200を返し、ログに残す。
 * @param {Request} request
 * @param {Record<string, string | undefined>} env
 * @param {{ fetch?: typeof fetch, log?: (...args: unknown[]) => void, db?: object | null }} deps
 * @returns {Promise<Response>}
 */
export async function handleWebhook(request, env, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? console.error;
  const secret = env.LINE_CHANNEL_SECRET;
  const accessToken = env.LINE_CHANNEL_ACCESS_TOKEN;

  if (!secret || !accessToken) {
    log('LINE_CHANNEL_SECRET または LINE_CHANNEL_ACCESS_TOKEN が設定されていません');
    return new Response('server not configured', { status: 500 });
  }

  const rawBody = await request.text();
  if (!verifySignature(rawBody, request.headers.get('x-line-signature'), secret)) {
    return new Response('invalid signature', { status: 401 });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response('invalid body', { status: 400 });
  }

  const ctx = {
    env,
    db: deps.db !== undefined ? deps.db : getDb(env),
    log,
    line: {
      getProfile: (userId) => getProfile(userId, accessToken, fetchImpl),
      linkRichMenu: (userId, richMenuId) => linkRichMenu(userId, richMenuId, accessToken, fetchImpl),
      unlinkRichMenu: (userId) => unlinkRichMenu(userId, accessToken, fetchImpl),
    },
  };

  const events = Array.isArray(payload.events) ? payload.events : [];
  await Promise.all(
    events.map(async (event) => {
      let messages;
      try {
        messages = await handleEvent(event, ctx);
      } catch (err) {
        log(err);
        // ボタンや入力への返事に失敗したときだけ、やり直しをお願いする
        const answerable = event?.type === 'message' || event?.type === 'postback';
        messages = answerable ? [{ type: 'text', text: TEXTS.error }] : null;
      }
      if (!messages || !event.replyToken) return;
      try {
        await replyMessage(event.replyToken, messages, accessToken, fetchImpl);
      } catch (err) {
        log(err);
      }
    }),
  );

  return new Response('ok', { status: 200 });
}
