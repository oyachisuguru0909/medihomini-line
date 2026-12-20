// Stripeとのやりとり（SDKは使わず、HTTPで直接呼ぶ）。
// 料金は「検索キー（lookup key）」で探すので、テスト環境と本番で料金のIDが違っても同じコードで動く。
import { createHmac, timingSafeEqual } from 'node:crypto';

export const LOOKUP_KEYS = { monthly: 'medihomini_monthly', setup: 'medihomini_setup' };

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

export async function stripeRequest(method, path, { secretKey, params, fetchImpl = fetch }) {
  const isGet = method === 'GET';
  const query = isGet && params ? `?${formEncode(params)}` : '';
  const res = await fetchImpl(`https://api.stripe.com/v1${path}${query}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey}`,
      ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
    },
    body: isGet ? undefined : formEncode(params ?? {}).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Stripe ${method} ${path} failed: ${res.status} ${body?.error?.message ?? ''}`);
  return body;
}

/** 検索キーから料金のIDを探す → { monthly: 'price_…', setup: 'price_…' } */
export async function findPrices({ secretKey, fetchImpl }) {
  const keys = Object.values(LOOKUP_KEYS);
  const { data } = await stripeRequest('GET', '/prices', {
    secretKey,
    fetchImpl,
    params: { active: 'true', lookup_keys: keys },
  });
  const byKey = Object.fromEntries((data ?? []).map((p) => [p.lookup_key, p.id]));
  const prices = { monthly: byKey[LOOKUP_KEYS.monthly], setup: byKey[LOOKUP_KEYS.setup] };
  if (!prices.monthly || !prices.setup) throw new Error(`Stripeに料金がありません（検索キー ${keys.join(', ')}）`);
  return prices;
}

/** 日本の消費税10%（外税）の税率を探す。環境変数 STRIPE_TAX_RATE_ID があればそれを使う */
export async function findTaxRate({ secretKey, fetchImpl, env = {} }) {
  if (env.STRIPE_TAX_RATE_ID) return env.STRIPE_TAX_RATE_ID;
  const { data } = await stripeRequest('GET', '/tax_rates', { secretKey, fetchImpl, params: { active: 'true', limit: 100 } });
  const rate = (data ?? []).find((r) => Number(r.percentage) === 10 && r.inclusive === false && r.country === 'JP');
  if (!rate) throw new Error('Stripeに消費税10%（外税・日本）の税率がありません');
  return rate.id;
}

/**
 * 申し込みの支払い画面（Checkout）をつくる。月額＋着手金（どちらも税別、消費税10%を足す）。
 * 法人名と事業所名も、この画面で入れてもらう。
 */
export async function createCheckoutSession({ secretKey, fetchImpl, prices, taxRateId, lineUserId, termsVersion, agreedAt, successUrl, cancelUrl }) {
  // 同意した規約の版と日時も持たせる（支払いが終わったら契約のデータに残す）
  const metadata = { line_user_id: lineUserId, terms_version: termsVersion, terms_agreed_at: agreedAt };
  const session = await stripeRequest('POST', '/checkout/sessions', {
    secretKey,
    fetchImpl,
    params: {
      mode: 'subscription',
      locale: 'ja',
      client_reference_id: lineUserId,
      success_url: successUrl,
      cancel_url: cancelUrl,
      line_items: [
        { price: prices.monthly, quantity: 1, tax_rates: [taxRateId] },
        { price: prices.setup, quantity: 1, tax_rates: [taxRateId] },
      ],
      custom_fields: [
        { key: 'org_name', type: 'text', label: { type: 'custom', custom: '法人名' } },
        { key: 'facility_name', type: 'text', label: { type: 'custom', custom: '事業所名' } },
      ],
      phone_number_collection: { enabled: 'true' },
      metadata,
      subscription_data: { metadata },
    },
  });
  return session;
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
