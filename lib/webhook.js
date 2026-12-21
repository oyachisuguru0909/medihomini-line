import { waitUntil as vercelWaitUntil } from '@vercel/functions';
import { verifySignature, replyMessage, pushMessage, getProfile, linkRichMenu, unlinkRichMenu, startLoading } from './line.js';
import { handleEvent, TEXTS } from './handler.js';
import { getDb } from './db.js';
import { checkBrainBatches } from './brain/queue.js';
import { checkMonthlyBundles } from './monthly.js';
import { karteUrl } from './karte.js';

/**
 * LINEのWebhookを受け取り、返事を送る。
 * LINEは200が返らないと失敗扱いにするため、処理や返事の送信に失敗しても200を返し、ログに残す。
 * @param {Request} request
 * @param {Record<string, string | undefined>} env
 * @param {{ fetch?: typeof fetch, log?: (...args: unknown[]) => void, db?: object | null, waitUntil?: Function, sleep?: Function }} deps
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
    fetch: fetchImpl,
    sleep: deps.sleep,
    baseUrl: new URL(request.url).origin,
    // 返事のあとも動かす仕事（頭脳の改善案づくりなど）
    waitUntil: deps.waitUntil ?? vercelWaitUntil,
    line: {
      push: (to, messages) => pushMessage(to, messages, accessToken, fetchImpl),
      getProfile: (userId) => getProfile(userId, accessToken, fetchImpl),
      linkRichMenu: (userId, richMenuId) => linkRichMenu(userId, richMenuId, accessToken, fetchImpl),
      unlinkRichMenu: (userId) => unlinkRichMenu(userId, accessToken, fetchImpl),
      startLoading: (userId, seconds) => startLoading(userId, seconds, accessToken, fetchImpl),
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
      // 時間のかかる返事（相談の答えなど）は { later } で返る。LINEには先に200を返し、できしだい返信する
      // （返信の期限が切れていたら、プッシュで送る）
      if (messages && typeof messages.later === 'function') {
        const to = event?.source?.type === 'user' ? event.source.userId : null;
        ctx.waitUntil(
          (async () => {
            let out;
            try {
              out = await messages.later();
            } catch (err) {
              log(err);
              out = [{ type: 'text', text: TEXTS.error }];
            }
            if (!out?.length) return;
            try {
              await replyMessage(event.replyToken, out, accessToken, fetchImpl);
            } catch (err) {
              log(err);
              if (to) await pushMessage(to, out, accessToken, fetchImpl).catch(log);
            }
          })(),
        );
        return;
      }
      if (!messages || !event.replyToken) return;
      try {
        await replyMessage(event.replyToken, messages, accessToken, fetchImpl);
      } catch (err) {
        log(err);
      }
    }),
  );

  // ついでに、バッチに出した頭脳の仕事が終わっていないか確かめる（終わっていれば受け取って知らせる）。
  // 毎月の配信の準備ができていれば送る
  if (ctx.db && env.ANTHROPIC_API_KEY) {
    ctx.waitUntil(
      checkBrainBatches(ctx.db, { env, fetchImpl, sleep: deps.sleep, push: ctx.line.push, log, karteUrl: karteUrl(env) })
        .then(() => checkMonthlyBundles(ctx.db, { env, push: ctx.line.push, log }))
        .catch(log),
    );
  }
  return new Response('ok', { status: 200 });
}
