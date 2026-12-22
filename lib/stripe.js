// Stripeとのやりとり（SDKは使わず、HTTPで直接呼ぶ）。
// 料金は「検索キー（lookup key）」で探すので、テスト環境と本番で料金のIDが違っても同じコードで動く。
import { createHmac, timingSafeEqual } from 'node:crypto';

export const LOOKUP_KEYS = { monthly: 'medihomini_monthly', setup: 'medihomini_setup' };
/** 1年分まとめて払いの料金（月額×12）。なければ仕組みがつくる（テスト環境と本番の両方で、手でつくらずに済む） */
export const ANNUAL_LOOKUP_KEY = 'medihomini_annual';
export const MIN_TERM_MONTHS = 12;

/** { a: { b: [1] } } → a[b][0]=1 の形にする（Stripeの書き方） */
export function formEncode(params, prefix = '', out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof value === 'object') formEncode(value, name, out);
    else out.append(name, String(value));
  }
  return out;
}

/** idempotencyKey を付けると、同じ鍵の依頼は何度送っても1回分だけ動く（Stripeの通知が2回来ても、契約が2つできない） */
export async function stripeRequest(method, path, { secretKey, params, fetchImpl = fetch, idempotencyKey = null }) {
  const isGet = method === 'GET';
  const query = isGet && params ? `?${formEncode(params)}` : '';
  const res = await fetchImpl(`https://api.stripe.com/v1${path}${query}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
      ...(idempotencyKey && !isGet ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: isGet ? undefined : formEncode(params ?? {}).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Stripe ${method} ${path} failed: ${res.status} ${body?.error?.message ?? ''}`);
  return body;
}

/**
 * 料金（税別）。Stripeになければ、仕組みがこの内容でつくる（本番に切り替えたとき、商品と料金を手でつくらずに済む）。
 * 金額を変えるときは、ここと申し込みページ（lib/liff-signup-page.js）・LINEの返事（lib/replies.js）をそろえ、Stripeの古い料金は止める
 */
export const CATALOG = {
  monthly: { product: 'メディホー mini 月額', amount: 9800, recurring: { interval: 'month' }, nickname: '月額（ジョブメドレーの運用）' },
  setup: { product: 'メディホー mini 着手金', amount: 30000, nickname: '着手金（打ち合わせと原稿づくり）' },
};

async function createCatalogPrice(kind, { secretKey, fetchImpl }) {
  const c = CATALOG[kind];
  const product = await stripeRequest('POST', '/products', {
    secretKey,
    fetchImpl,
    idempotencyKey: `medihomini-${kind}-product-v1`,
    params: { name: c.product, metadata: { medihomini: kind } },
  });
  const price = await stripeRequest('POST', '/prices', {
    secretKey,
    fetchImpl,
    idempotencyKey: `medihomini-${kind}-price-v1-${c.amount}`,
    params: { currency: 'jpy', unit_amount: c.amount, product: product.id, lookup_key: LOOKUP_KEYS[kind], nickname: c.nickname, recurring: c.recurring },
  });
  return price.id;
}

/** 検索キーから料金のIDを探す → { monthly: 'price_…', setup: 'price_…' }。なければつくる（create: false なら探すだけ） */
export async function findPrices({ secretKey, fetchImpl, create = true }) {
  const keys = Object.values(LOOKUP_KEYS);
  const { data } = await stripeRequest('GET', '/prices', {
    secretKey,
    fetchImpl,
    params: { active: 'true', lookup_keys: keys },
  });
  const byKey = Object.fromEntries((data ?? []).map((p) => [p.lookup_key, p.id]));
  const prices = { monthly: byKey[LOOKUP_KEYS.monthly], setup: byKey[LOOKUP_KEYS.setup] };
  for (const kind of ['monthly', 'setup']) {
    if (!prices[kind] && create) prices[kind] = await createCatalogPrice(kind, { secretKey, fetchImpl });
  }
  if (!prices.monthly || !prices.setup) throw new Error(`Stripeに料金がありません（検索キー ${keys.join(', ')}）`);
  return prices;
}

/** 1年分まとめて払いの料金（月額×12・1回払い）のID。なければ、月額と同じ金額の12か月分でつくる */
export async function ensureAnnualPrice({ secretKey, fetchImpl, monthlyPriceId }) {
  const { data } = await stripeRequest('GET', '/prices', { secretKey, fetchImpl, params: { active: 'true', lookup_keys: [ANNUAL_LOOKUP_KEY] } });
  if (data?.[0]?.id) return data[0].id;
  const monthly = await stripeRequest('GET', `/prices/${monthlyPriceId}`, { secretKey, fetchImpl });
  if (!Number.isInteger(monthly.unit_amount) || monthly.currency !== 'jpy') throw new Error('月額の料金（円）が読み取れません');
  const product = await stripeRequest('POST', '/products', {
    secretKey,
    fetchImpl,
    idempotencyKey: 'medihomini-annual-product-v1',
    params: { name: 'メディホー mini 1年分（12か月）', metadata: { medihomini: 'annual' } },
  });
  const price = await stripeRequest('POST', '/prices', {
    secretKey,
    fetchImpl,
    idempotencyKey: `medihomini-annual-price-v1-${monthly.unit_amount}`,
    params: { currency: 'jpy', unit_amount: monthly.unit_amount * MIN_TERM_MONTHS, product: product.id, lookup_key: ANNUAL_LOOKUP_KEY, nickname: '1年分まとめて払い' },
  });
  return price.id;
}

/** 日時に月を足す（同じ日・同じ時刻。Stripeの毎月の請求日と同じ数え方） */
export function addMonths(date, months) {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/** 日本の消費税10%（外税）の税率を探す。環境変数 STRIPE_TAX_RATE_ID があればそれを使う。なければつくる（create: false なら探すだけ） */
export async function findTaxRate({ secretKey, fetchImpl, env = {}, create = true }) {
  if (env.STRIPE_TAX_RATE_ID) return env.STRIPE_TAX_RATE_ID;
  const { data } = await stripeRequest('GET', '/tax_rates', { secretKey, fetchImpl, params: { active: 'true', limit: 100 } });
  const rate = (data ?? []).find((r) => Number(r.percentage) === 10 && r.inclusive === false && r.country === 'JP');
  if (rate) return rate.id;
  if (!create) throw new Error('Stripeに消費税10%（外税・日本）の税率がありません');
  const created = await stripeRequest('POST', '/tax_rates', {
    secretKey,
    fetchImpl,
    idempotencyKey: 'medihomini-tax-jp10-v1',
    params: { display_name: '消費税', percentage: 10, inclusive: false, country: 'JP', description: '日本の消費税10%（外税）' },
  });
  return created.id;
}

/**
 * 申し込みの支払い画面（Checkout）をつくる。どちらも税別で、消費税10%を足す。法人名と事業所名も、この画面で入れてもらう。
 * - monthly（毎月払い）：月額＋着手金。2か月目から毎月、同じ日に引き落とす（定期課金）
 * - annual（1年分まとめて払い）：12か月分＋着手金を1回で受け取る。分割に対応したカードなら、この画面で分割・リボを選べる
 *   （分割でも当社には一括で入金される）。カードは13か月目からの毎月の自動更新に使うため保存する
 */
export async function createCheckoutSession({ secretKey, fetchImpl, prices, taxRateId, lineUserId, termsVersion, agreedAt, successUrl, cancelUrl, plan = 'monthly' }) {
  // 同意した規約の版と日時も持たせる（支払いが終わったら契約のデータに残す）
  const metadata = { line_user_id: lineUserId, terms_version: termsVersion, terms_agreed_at: agreedAt, plan };
  const common = {
    locale: 'ja',
    client_reference_id: lineUserId,
    success_url: successUrl,
    cancel_url: cancelUrl,
    custom_fields: [
      { key: 'org_name', type: 'text', label: { type: 'custom', custom: '法人名' } },
      { key: 'facility_name', type: 'text', label: { type: 'custom', custom: '事業所名' } },
    ],
    phone_number_collection: { enabled: 'true' },
    metadata,
  };
  const params =
    plan === 'annual'
      ? {
          ...common,
          mode: 'payment',
          line_items: [
            { price: prices.annual, quantity: 1, tax_rates: [taxRateId] },
            { price: prices.setup, quantity: 1, tax_rates: [taxRateId] },
          ],
          customer_creation: 'always',
          payment_method_types: ['card'],
          payment_method_options: { card: { installments: { enabled: 'true' } } },
          payment_intent_data: { setup_future_usage: 'off_session', description: 'メディホー mini 1年分（12か月）＋着手金', metadata },
        }
      : {
          ...common,
          mode: 'subscription',
          line_items: [
            { price: prices.monthly, quantity: 1, tax_rates: [taxRateId] },
            { price: prices.setup, quantity: 1, tax_rates: [taxRateId] },
          ],
          subscription_data: { metadata },
        };
  return stripeRequest('POST', '/checkout/sessions', { secretKey, fetchImpl, params });
}

/**
 * 1年分まとめて払いのあと、13か月目からの毎月の自動更新をつくる（最初に払ったカードで、Stripeが自動で引き落とす）。
 * 12か月目までは請求しない（trial_end）。同じ支払いの通知が何度来ても、自動更新は1つだけ（idempotencyKey）
 * @returns {Promise<{ id: string, trial_end: number }>}
 */
export async function createRenewalSubscription({ secretKey, fetchImpl, session, monthlyPriceId, taxRateId }) {
  const pi = await stripeRequest('GET', `/payment_intents/${session.payment_intent}`, { secretKey, fetchImpl });
  const paymentMethod = typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id;
  if (!paymentMethod) throw new Error('1年分の支払いのカードが見つかりません');
  await stripeRequest('POST', `/customers/${session.customer}`, {
    secretKey,
    fetchImpl,
    idempotencyKey: `renewal-pm-${session.id}`,
    params: { invoice_settings: { default_payment_method: paymentMethod } },
  });
  const paidAt = new Date((session.created ?? Math.floor(Date.now() / 1000)) * 1000);
  const renewAt = Math.floor(addMonths(paidAt, MIN_TERM_MONTHS).getTime() / 1000);
  return stripeRequest('POST', '/subscriptions', {
    secretKey,
    fetchImpl,
    idempotencyKey: `renewal-sub-${session.id}`,
    params: {
      customer: session.customer,
      items: [{ price: monthlyPriceId, tax_rates: [taxRateId] }],
      default_payment_method: paymentMethod,
      trial_end: renewAt,
      proration_behavior: 'none',
      metadata: { ...(session.metadata ?? {}), plan: 'annual', checkout_session: session.id },
    },
  });
}

/**
 * 解約を受け付ける。12か月目までなら12か月目の終わりに、それ以降なら今の月の終わりに終える（その先の引き落としはない）。
 * @returns {Promise<Date>} 終わる日時
 */
export async function scheduleCancellation({ secretKey, fetchImpl, subscriptionId, now = new Date() }) {
  const sub = await stripeRequest('GET', `/subscriptions/${subscriptionId}`, { secretKey, fetchImpl });
  // 最低契約期間の終わり：1年分まとめて払いは自動更新の始まり（trial_end）、毎月払いは始まりから12か月
  const boundary = sub.metadata?.plan === 'annual' && sub.trial_end ? new Date(sub.trial_end * 1000) : addMonths(new Date(sub.start_date * 1000), MIN_TERM_MONTHS);
  const params = now < boundary ? { cancel_at: Math.floor(boundary.getTime() / 1000), proration_behavior: 'none' } : { cancel_at_period_end: 'true' };
  const res = await stripeRequest('POST', `/subscriptions/${subscriptionId}`, { secretKey, fetchImpl, params });
  const end = res.cancel_at ?? res.items?.data?.[0]?.current_period_end ?? res.current_period_end;
  if (!end) throw new Error('終わる日が読み取れません');
  return new Date(end * 1000);
}

/** 受け付けた解約を取り消す（続けることになったとき） */
export async function undoCancellation({ secretKey, fetchImpl, subscriptionId }) {
  const sub = await stripeRequest('GET', `/subscriptions/${subscriptionId}`, { secretKey, fetchImpl });
  const params = sub.cancel_at_period_end ? { cancel_at_period_end: 'false' } : { cancel_at: '' };
  return stripeRequest('POST', `/subscriptions/${subscriptionId}`, { secretKey, fetchImpl, params });
}

let setupCache = null; // 料金と税率のID（10分使い回す）

/** テスト用 */
export function resetStripeSetupCache() {
  setupCache = null;
}

/** 料金（毎月・着手金・1年分）と税率のIDをまとめて読む（10分使い回す） */
export async function loadStripeSetup(env, fetchImpl = fetch, { annual = false } = {}) {
  const key = env.STRIPE_SECRET_KEY;
  if (!setupCache || setupCache.key !== key || Date.now() - setupCache.at > 10 * 60 * 1000) {
    const [prices, taxRateId] = await Promise.all([findPrices({ secretKey: key, fetchImpl }), findTaxRate({ secretKey: key, fetchImpl, env })]);
    setupCache = { key, at: Date.now(), prices, taxRateId };
  }
  if (annual && !setupCache.prices.annual) {
    setupCache.prices = { ...setupCache.prices, annual: await ensureAnnualPrice({ secretKey: key, fetchImpl, monthlyPriceId: setupCache.prices.monthly }) };
  }
  return setupCache;
}

/**
 * Stripeからの通知（Webhook）が本物かを確かめる。Stripe-Signature: t=時刻,v1=署名
 * @returns {boolean}
 */
export function verifyStripeSignature(rawBody, header, secret, { toleranceSec = 300, now = Date.now() } = {}) {
  if (!header || !secret) return false;
  const parts = Object.groupBy
    ? Object.groupBy(header.split(','), (p) => p.split('=')[0])
    : header.split(',').reduce((acc, p) => ((acc[p.split('=')[0]] ??= []).push(p), acc), {});
  const timestamp = Number(parts.t?.[0]?.split('=')[1]);
  const signatures = (parts.v1 ?? []).map((p) => p.slice(3));
  if (!timestamp || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - timestamp) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  return signatures.some((sig) => {
    const given = Buffer.from(sig, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** Checkoutの入力欄（法人名など）の値を取り出す */
export function customFieldValue(session, key) {
  const field = (session.custom_fields ?? []).find((f) => f.key === key);
  return field?.text?.value?.trim() || null;
}
