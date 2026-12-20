// カードの変更（Stripeのカスタマーポータル）。会員が自分で変えられるのは支払い方法と請求書の確認だけ（解約はできない）。
// LINEのボタンのリンクは期限つきの合言葉にして、開いたときにポータルをつくってそこへ移す（ポータルのURLは短い時間で切れるため）。
// GET /api/card?t=合言葉
import { generateToken } from './invite.js';
import { getSetting, setSetting, listMembers } from './store.js';
import { stripeRequest } from './stripe.js';
import { getDb } from './db.js';

export const CARD_LINK_MINUTES = 60;

export const CARD_TEXTS = {
  ownerOnly: 'カードの変更は、代表者さまだけができます。',
  notReady: 'カードの変更の準備ができていません。お手数ですが［相談する］からお知らせください。',
  menu: 'カードの変更・請求書の確認ができます（1時間以内に開いてください）。',
  paymentFailed: 'お支払いが確認できませんでした（カードの有効期限切れなど）。下のボタンからカードを変更してください。変更が終わると、自動で再開します。',
  resumed: 'お支払いを確認しました。サービスを再開しました。',
  linkExpired: 'このリンクは使えなくなりました。LINEのメニューの［契約・担当者］→［カードの変更］から開き直してください。',
  portalFailed: 'カードの変更ページを開けませんでした。少し時間をおいて、もう一度お試しください。',
};

const mode = (secretKey) => (/^(sk|rk)_live_/.test(secretKey ?? '') ? 'live' : 'test');

/** 期限つきのリンクをつくる（代表者だけ） */
export async function createCardLink(db, { organizationId, userId, baseUrl, minutes = CARD_LINK_MINUTES }) {
  const token = generateToken();
  await db.query(
    "INSERT INTO card_links (token, organization_id, created_by, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4))",
    [token, organizationId, userId ?? null, minutes],
  );
  return `${baseUrl}/api/card?t=${encodeURIComponent(token)}`;
}

export function cardButtonMessage(url, body = CARD_TEXTS.menu) {
  return {
    type: 'template',
    altText: 'カードの変更',
    template: { type: 'buttons', text: body.slice(0, 160), actions: [{ type: 'uri', label: 'カードを変更する', uri: url }] },
  };
}

/** ポータルの設定（支払い方法の変更と請求書だけ）。テスト環境と本番で別々につくって、IDを覚えておく */
export async function ensurePortalConfiguration(db, { secretKey, fetchImpl, baseUrl }) {
  const key = `stripe_portal_configuration:${mode(secretKey)}`;
  const saved = await getSetting(db, key);
  if (saved?.id) return saved.id;
  const config = await stripeRequest('POST', '/billing_portal/configurations', {
    secretKey,
    fetchImpl,
    params: {
      business_profile: { headline: 'メディホー mini', privacy_policy_url: `${baseUrl}/privacy`, terms_of_service_url: `${baseUrl}/terms` },
      default_return_url: `${baseUrl}/card-done`,
      features: {
        payment_method_update: { enabled: true },
        invoice_history: { enabled: true },
        customer_update: { enabled: false },
        subscription_cancel: { enabled: false },
        subscription_update: { enabled: false },
      },
    },
  });
  await setSetting(db, key, { id: config.id });
  return config.id;
}

const page = (message, status) =>
  new Response(
    `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>カードの変更｜メディホー mini</title><body style="font-family:sans-serif;max-width:560px;margin:40px auto;padding:0 16px;line-height:1.7"><p>${message}</p></body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );

/** リンクを開いたとき：合言葉を確かめて、その契約のポータルへ移す */
export async function handleCard(request, env, deps = {}) {
  const log = deps.log ?? console.error;
  const fetchImpl = deps.fetch ?? fetch;
  const url = new URL(request.url);
  const token = url.searchParams.get('t') ?? '';
  const db = deps.db !== undefined ? deps.db : getDb(env);
  if (!db || !env.STRIPE_SECRET_KEY) return page(CARD_TEXTS.notReady, 503);
  const [row] = token
    ? await db.query(
        `SELECT o.id, o.stripe_customer_id FROM card_links c JOIN organizations o ON o.id = c.organization_id
          WHERE c.token = $1 AND c.expires_at > now() AND o.status <> 'canceled'`,
        [token],
      )
    : [];
  if (!row?.stripe_customer_id) return page(CARD_TEXTS.linkExpired, 410);
  try {
    const configuration = await ensurePortalConfiguration(db, { secretKey: env.STRIPE_SECRET_KEY, fetchImpl, baseUrl: url.origin });
    const session = await stripeRequest('POST', '/billing_portal/sessions', {
      secretKey: env.STRIPE_SECRET_KEY,
      fetchImpl,
      params: { customer: row.stripe_customer_id, configuration, return_url: `${url.origin}/card-done`, locale: 'ja' },
    });
    return new Response(null, { status: 303, headers: { location: session.url, 'cache-control': 'no-store' } });
  } catch (err) {
    log(err);
    return page(CARD_TEXTS.portalFailed, 502);
  }
}

/** 契約の代表者たちにLINEで送る（支払いが止まったとき・戻ったとき） */
export async function notifyOwners(db, organizationId, messages, { push, log = console.error }) {
  const owners = (await listMembers(db, organizationId)).filter((m) => m.role === 'owner');
  await Promise.all(owners.map((o) => push(o.line_user_id, messages).catch(log)));
  return owners.length;
}
