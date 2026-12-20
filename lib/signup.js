// 申し込み。LINEの［申し込む］→ 申し込みページ（LIFF）→ POST /api/signup → Stripeの支払い画面へ。
// 支払いが終わったら、Stripeからの通知（lib/stripe-webhook.js）で代表者に登録する。
import { getDb } from './db.js';
import { verifyIdToken, getBotInfo } from './line.js';
import { findMember } from './store.js';
import { loginChannelId } from './register.js';
import { findPrices, findTaxRate, createCheckoutSession } from './stripe.js';
import { chatUrl } from './invite.js';
import { TERMS_VERSION } from './legal.js';

export const SIGNUP_TEXTS = {
  already: (m) => `「${m.organization_name}」で、すでにご契約いただいています。`,
  loginFailed: 'LINEのログインを確認できませんでした。申し込みのリンクを開き直してください。',
  notReady: 'ただいま申し込みの準備中です。少し時間をおいて、もう一度お試しください。',
  needAgreement: '利用規約とプライバシーポリシーへの同意が必要です。',
  termsUpdated: '規約が更新されました。申し込みのリンクを開き直して、内容をご確認ください。',
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const baseUrl = (request, env) => (env.PUBLIC_BASE_URL || new URL(request.url).origin).replace(/\/+$/, '');

let stripeCache = null; // 料金と税率のID（10分使い回す）

/** テスト用 */
export function resetSignupCache() {
  stripeCache = null;
}

async function stripeSetup(env, fetchImpl) {
  const key = env.STRIPE_SECRET_KEY;
  if (stripeCache && stripeCache.key === key && Date.now() - stripeCache.at < 10 * 60 * 1000) return stripeCache;
  const [prices, taxRateId] = await Promise.all([
    findPrices({ secretKey: key, fetchImpl }),
    findTaxRate({ secretKey: key, fetchImpl, env }),
  ]);
  stripeCache = { key, at: Date.now(), prices, taxRateId };
  return stripeCache;
}

/**
 * POST /api/signup 本文 { idToken, agreed: true, termsVersion } → { url }（支払い画面）または { already: true }
 * 同意した規約の版と日時は、Stripeの支払い画面に持たせ、支払いが終わったら契約のデータに残す。
 */
export async function handleSignup(request, env, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? console.error;
  if (request.method !== 'POST') return json({ ok: false }, 405);
  const body = await request.json().catch(() => null);
  if (typeof body?.idToken !== 'string' || !body.idToken) return json({ ok: false, message: SIGNUP_TEXTS.loginFailed }, 400);
  if (body.agreed !== true) return json({ ok: false, message: SIGNUP_TEXTS.needAgreement }, 400);
  if (body.termsVersion !== TERMS_VERSION) return json({ ok: false, message: SIGNUP_TEXTS.termsUpdated }, 409);

  const db = deps.db !== undefined ? deps.db : getDb(env);
  const channelId = loginChannelId(env);
  if (!db || !channelId || !env.STRIPE_SECRET_KEY) {
    log('申し込みに必要な設定（DATABASE_URL、LIFF_ID、STRIPE_SECRET_KEY）がありません');
    return json({ ok: false, message: SIGNUP_TEXTS.notReady }, 503);
  }

  try {
    const claims = await verifyIdToken(body.idToken, channelId, fetchImpl);
    if (!claims) return json({ ok: false, message: SIGNUP_TEXTS.loginFailed }, 401);

    const member = await findMember(db, claims.sub);
    if (member) return json({ ok: true, already: true, message: SIGNUP_TEXTS.already(member) });

    const { prices, taxRateId } = await stripeSetup(env, fetchImpl);
    const base = baseUrl(request, env);
    const session = await createCheckoutSession({
      secretKey: env.STRIPE_SECRET_KEY,
      fetchImpl,
      prices,
      taxRateId,
      lineUserId: claims.sub,
      termsVersion: TERMS_VERSION,
      agreedAt: (deps.now ? new Date(deps.now) : new Date()).toISOString(),
      successUrl: `${base}/api/signup-done`,
      cancelUrl: `${base}/api/signup-done?canceled=1`,
    });
    return json({ ok: true, url: session.url });
  } catch (err) {
    log(err);
    return json({ ok: false, message: SIGNUP_TEXTS.notReady }, 500);
  }
}

let botCache = null;

/** 支払いのあとに出るページ（Stripeの支払い画面から戻ってくる） */
export async function handleSignupDone(request, env, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const canceled = new URL(request.url).searchParams.has('canceled');
  if (!botCache && env.LINE_CHANNEL_ACCESS_TOKEN) {
    botCache = await getBotInfo(env.LINE_CHANNEL_ACCESS_TOKEN, fetchImpl).catch(() => null);
  }
  const chat = botCache?.basicId ? chatUrl(botCache.basicId) : null;
  const title = canceled ? 'お申し込みを中止しました' : 'お申し込みありがとうございます';
  // 打ち合わせの予約ページ（SCHEDULING_URL）があれば、日時を選ぶボタンを出す
  const scheduling = !canceled && /^https:\/\/[^\s"'<>]+$/.test(env.SCHEDULING_URL ?? '') ? env.SCHEDULING_URL : null;
  const lead = canceled
    ? 'お支払いは行われていません。もう一度申し込むときは、LINEの［申し込む］から開いてください。'
    : scheduling
      ? 'このあと、LINEに「代表者として登録しました」というお知らせが届きます。次は、求人原稿をつくる打ち合わせです。下のボタンから、ご都合のよい日時を選んでください。'
      : 'このあと、LINEに「代表者として登録しました」というお知らせが届きます。打ち合わせの日程は、担当からLINEでご連絡します。';
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const buttons = [
    scheduling ? `<a class="btn" href="${esc(scheduling)}">打ち合わせの日時を選ぶ</a>` : '',
    chat ? `<a class="btn${scheduling ? ' sub' : ''}" href="${chat}">LINEのトークに戻る</a>` : '',
  ].join('');
  const html = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${title}</title>
<style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;background:#f5f6f7;color:#1f2328;line-height:1.7}
main{max-width:440px;margin:0 auto;padding:32px 20px}h1{font-size:20px;margin:0 0 16px}
.card{background:#fff;border-radius:14px;padding:20px;box-shadow:0 1px 2px rgba(0,0,0,.06)}
.btn{display:block;text-align:center;padding:15px;border-radius:10px;background:#06c755;color:#fff;font-weight:700;text-decoration:none;margin-top:16px}
.btn.sub{background:#fff;color:#06c755;border:1px solid #06c755}
</style></head>
<body><main><h1>${title}</h1><div class="card"><p>${lead}</p>${buttons}</div></main></body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
