// Stripeからの通知（Webhook）。POST /api/stripe/webhook
// - checkout.session.completed … 申し込みの支払いが終わった → 契約・事業所・代表者をつくり、会員用メニューに切り替えて、LINEでお知らせ
//   （1年分まとめて払いなら、13か月目からの毎月の自動更新を、最初に払ったカードでつくる）
// - invoice.payment_failed … 支払いが止まった → 契約を「停止中」にし（媒体の操作などを止めるため）、代表者にカードの変更ボタンを送る
// - invoice.paid … 支払いが戻った → 「停止中」なら「利用中」に戻し、代表者に知らせる
// - customer.subscription.deleted … 契約が終わった → 「解約」にする
import { getDb } from './db.js';
import { verifyStripeSignature, customFieldValue, createRenewalSubscription, loadStripeSetup } from './stripe.js';
import { createContractFromCheckout, setOrganizationStatusByCustomer } from './store.js';
import { linkRichMenu, pushMessage, getProfile } from './line.js';
import { getMemberRichMenuId } from './richmenu.js';
import { createCardLink, cardButtonMessage, notifyOwners, CARD_TEXTS } from './card.js';

const ymd = (d) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10).replace(/-0?/g, '/').replace(/^(\d+)\//, '$1/');

/** 1年分まとめて払いの案内（いつまで払い済みで、いつから毎月の引き落としか） */
export const ANNUAL_NOTE = (paidThrough, renewAt) => `お支払い：1年分（${paidThrough}まで）をお受けしました。${renewAt}からは毎月10,780円（税込）を、ご登録のカードで自動でお支払いいただきます。`;

export const WELCOME_TEXT = (orgName, schedulingUrl = null, paymentNote = null) => `お申し込みありがとうございます。
「${orgName}」の代表者として登録しました。${paymentNote ? `\n${paymentNote}` : ''}

次は、求人原稿をつくる打ち合わせです。${schedulingUrl ? `下のリンクから、ご都合のよい日時を選んでください。\n${schedulingUrl}` : '日程は担当からこのトークでご連絡します。'}
下のメニューの［契約・担当者］から、職員の方も招待できます。`;

export const NOT_OWNER_TEXT = `お申し込みありがとうございます。
このLINEは別のご契約に登録されているため、代表者の登録は担当が確認してから行います。少しお待ちください。`;

const ok = (text = 'ok') => new Response(text, { status: 200 });

async function onCheckoutCompleted(session, ctx) {
  if (session.payment_status !== 'paid') return 'skipped';
  const annual = session.mode === 'payment' && session.metadata?.plan === 'annual';
  if (session.mode !== 'subscription' && !annual) return 'skipped';
  const lineUserId = session.client_reference_id;
  if (!lineUserId || !session.customer || (!annual && !session.subscription)) {
    ctx.log('申し込みにLINEのIDか契約のIDがありません', session.id);
    return 'skipped';
  }
  // 1年分まとめて払い：13か月目からの毎月の自動更新を先につくる（同じ通知が何度来ても1つだけ。つくれなければ500で返し、Stripeに送り直してもらう）
  let subscriptionId = session.subscription;
  let paidThrough = null;
  let paymentNote = null;
  if (annual) {
    const { prices, taxRateId } = await loadStripeSetup(ctx.env, ctx.fetch);
    const renewal = await createRenewalSubscription({ secretKey: ctx.env.STRIPE_SECRET_KEY, fetchImpl: ctx.fetch, session, monthlyPriceId: prices.monthly, taxRateId });
    subscriptionId = renewal.id;
    const renewAt = new Date(renewal.trial_end * 1000);
    const lastPaid = new Date(renewAt.getTime() - 86_400_000);
    paidThrough = new Date(lastPaid.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
    paymentNote = ANNUAL_NOTE(ymd(lastPaid), ymd(renewAt));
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
    subscriptionId,
    plan: annual ? 'annual' : 'monthly',
    paidThrough,
    termsVersion: session.metadata?.terms_version ?? null,
    termsAgreedAt: session.metadata?.terms_agreed_at ?? null,
  });
  if (!result.created) return 'duplicate'; // 同じ通知が2回目に来た
  if (!token) return 'created';

  if (result.owner) {
    const richMenuId = await getMemberRichMenuId(ctx.db, ctx.env).catch(() => null);
    if (richMenuId) await linkRichMenu(lineUserId, richMenuId, token, ctx.fetch).catch(ctx.log);
  }
  const text = result.owner ? WELCOME_TEXT(orgName, ctx.env.SCHEDULING_URL || null, paymentNote) : NOT_OWNER_TEXT;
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
  const ctx = { env, db, log, fetch: deps.fetch ?? fetch, baseUrl: new URL(request.url).origin };
  const token = env.LINE_CHANNEL_ACCESS_TOKEN;
  const push = (to, messages) => (token ? pushMessage(to, messages, token, ctx.fetch) : Promise.resolve());
  const object = event.data?.object ?? {};

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        return ok(await onCheckoutCompleted(object, ctx));
      case 'invoice.payment_failed': {
        // 止めたのが今回なら（「利用中」→「停止中」）、代表者にカードの変更ボタンを送る。Stripeの再試行のたびには送らない
        const [orgId] = await setOrganizationStatusByCustomer(db, object.customer, 'paused', { onlyFrom: 'active' });
        if (orgId) {
          const url = await createCardLink(db, { organizationId: orgId, userId: null, baseUrl: ctx.baseUrl, minutes: 7 * 24 * 60 });
          await notifyOwners(db, orgId, [cardButtonMessage(url, CARD_TEXTS.paymentFailed)], { push, log });
        }
        return ok();
      }
      case 'invoice.paid': {
        const [orgId] = await setOrganizationStatusByCustomer(db, object.customer, 'active', { onlyFrom: 'paused' });
        if (orgId) await notifyOwners(db, orgId, [{ type: 'text', text: CARD_TEXTS.resumed }], { push, log });
        return ok();
      }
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
