// Stripeからの通知（Webhook）。POST /api/stripe/webhook
// - checkout.session.completed … 申し込みの支払いが終わった → 契約・事業所・代表者をつくり、会員用メニューに切り替えて、LINEでお知らせ
// - invoice.payment_failed … 支払いが止まった → 契約を「停止中」にする（媒体の操作などを止めるため）
// - invoice.paid … 支払いが戻った → 「停止中」なら「利用中」に戻す
// - customer.subscription.deleted … 契約が終わった → 「解約」にする
import { getDb } from './db.js';
import { verifyStripeSignature, customFieldValue } from './stripe.js';
import { createContractFromCheckout, setOrganizationStatusByCustomer } from './store.js';
import { linkRichMenu, pushMessage, getProfile } from './line.js';
import { getMemberRichMenuId } from './richmenu.js';

export const WELCOME_TEXT = (orgName) => `お申し込みありがとうございます。
「${orgName}」の代表者として登録しました。

次は、求人原稿をつくる打ち合わせです。日程は担当からこのトークでご連絡します。
下のメニューの［契約・担当者］から、職員の方も招待できます。`;

export const NOT_OWNER_TEXT = `お申し込みありがとうございます。
このLINEは別のご契約に登録されているため、代表者の登録は担当が確認してから行います。少しお待ちください。`;

const ok = (text = 'ok') => new Response(text, { status: 200 });

async function onCheckoutCompleted(session, ctx) {
  if (session.mode !== 'subscription' || session.payment_status !== 'paid') return 'skipped';
  const lineUserId = session.client_reference_id;
  if (!lineUserId || !session.subscription) {
    ctx.log('申し込みにLINEのIDか契約のIDがありません', session.id);
    return 'skipped';
  }
  const token = ctx.env.LINE_CHANNEL_ACCESS_TOKEN;
  const displayName = token ? (await getProfile(lineUserId, token, ctx.fetch).catch(() => null))?.displayName : null;
  const orgName = customFieldValue(session, 'org_name') ?? session.customer_details?.name ?? '（法人名なし）';
  const result = await createContractFromCheckout(ctx.db, {
    lineUserId,
    displayName,
    orgName,
    facilityName: customFieldValue(session, 'facility_name'),
    customerId: session.customer,
    subscriptionId: session.subscription,
    termsVersion: session.metadata?.terms_version ?? null,
    termsAgreedAt: session.metadata?.terms_agreed_at ?? null,
  });
  if (!result.created) return 'duplicate'; // 同じ通知が2回目に来た
  if (!token) return 'created';

  if (result.owner) {
    const richMenuId = await getMemberRichMenuId(ctx.db, ctx.env).catch(() => null);
    if (richMenuId) await linkRichMenu(lineUserId, richMenuId, token, ctx.fetch).catch(ctx.log);
  }
  const text = result.owner ? WELCOME_TEXT(orgName) : NOT_OWNER_TEXT;
  await pushMessage(lineUserId, [{ type: 'text', text }], token, ctx.fetch).catch(ctx.log);
  return 'created';
}

export async function handleStripeWebhook(request, env, deps = {}) {
  const log = deps.log ?? console.error;
  const rawBody = await request.text();
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    log('STRIPE_WEBHOOK_SECRET が設定されていません');
    return new Response('not configured', { status: 500 });
  }
  if (!verifyStripeSignature(rawBody, request.headers.get('stripe-signature'), secret, { now: deps.now })) {
    return new Response('invalid signature', { status: 400 });
  }
  const event = JSON.parse(rawBody);
  const db = deps.db !== undefined ? deps.db : getDb(env);
  if (!db) return new Response('database not configured', { status: 500 });
  const ctx = { env, db, log, fetch: deps.fetch ?? fetch };
  const object = event.data?.object ?? {};

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        return ok(await onCheckoutCompleted(object, ctx));
      case 'invoice.payment_failed':
        await setOrganizationStatusByCustomer(db, object.customer, 'paused', { onlyFrom: 'active' });
        return ok();
      case 'invoice.paid':
        await setOrganizationStatusByCustomer(db, object.customer, 'active', { onlyFrom: 'paused' });
        return ok();
      case 'customer.subscription.deleted':
        await setOrganizationStatusByCustomer(db, object.customer, 'canceled');
        return ok();
      default:
        return ok('ignored');
    }
  } catch (err) {
    log(err);
    return new Response('error', { status: 500 }); // Stripeがあとで送り直す
  }
}
