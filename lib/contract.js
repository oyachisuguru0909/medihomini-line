// 契約の期間・更新・解約。最低契約期間は12か月。13か月目からは1か月ごとの自動更新（毎月10,780円・ご登録のカード）。
// - 満了の30日前に、代表者へ「13か月目から自動で更新されます」とLINEで知らせる（定期実行。1契約1回）
// - 解約の申し出は運営が受け付ける（LINEの管理コマンド「解約受付 契約番号」）。
//   12か月目までなら12か月目の終わりに、それ以降なら今の月の終わりに終える（その先の引き落としはない）。終わるとStripeの通知で「解約」になる
import { addMonths, scheduleCancellation, undoCancellation, MIN_TERM_MONTHS } from './stripe.js';
import { notifyOwners } from './card.js';

const DAY_MS = 86_400_000;
const jstDate = (d) => new Date(new Date(d).getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
const md = (ymd) => `${Number(ymd.slice(0, 4))}年${Number(ymd.slice(5, 7))}月${Number(ymd.slice(8, 10))}日`;

export const CONTRACT_TEXTS = {
  renewal: (end, renew) =>
    `【ご契約の更新のお知らせ】\n${end}で、最低契約期間の12か月が満了します。\n${renew}からは1か月ごとの自動更新になり、毎月10,780円（税込）をご登録のカードでお支払いいただきます。お手続きはいりません。\n更新しない場合は、${end}までに下のメニューの［相談する］からお知らせください。`,
  canceledMember: (end) => `解約のお申し出を受け付けました。${end}まで、これまでどおりご利用いただけます。それより後のお支払いはありません。`,
  canceledAdmin: (id, name, end) => `契約#${id}「${name}」の解約を受け付けました。${end}で終わります（それより後の引き落としはありません）。代表者にお知らせしました。`,
  undoneAdmin: (id, name) => `契約#${id}「${name}」の解約の受け付けを取り消しました。これまでどおり自動で更新します。`,
  notFound: (id) => `契約#${id}は見つかりませんでした。「契約一覧」で番号を確認してください。`,
  noStripe: (id) => `契約#${id}は、カード払いの契約ではありません（Stripeの定期課金がありません）。`,
  noKey: 'Stripeのキー（STRIPE_SECRET_KEY）がないため、受け付けられません。',
  alreadyEnded: (id) => `契約#${id}は、すでに解約になっています。`,
  notCanceled: (id) => `契約#${id}は、解約を受け付けていません。`,
};

/** 最低契約期間が終わり、毎月の自動更新に変わる日（日本時間の日付） */
export function renewalDate(org) {
  if (org.plan === 'annual' && org.paid_through) {
    const d = typeof org.paid_through === 'string' ? org.paid_through.slice(0, 10) : jstDate(org.paid_through);
    return jstDate(new Date(`${d}T00:00:00+09:00`).getTime() + DAY_MS);
  }
  return jstDate(addMonths(new Date(org.created_at), MIN_TERM_MONTHS));
}

/** 満了の30日前の更新のお知らせ（定期実行から。1契約1回だけ） */
export async function sendRenewalNotices(db, { now = new Date(), push = null, log = console.error } = {}) {
  if (!push) return { sent: 0 };
  const today = jstDate(now);
  const candidates = await db.query(
    `SELECT id, name, plan, paid_through::text AS paid_through, created_at FROM organizations
      WHERE status = 'active' AND renewal_notice_at IS NULL AND cancel_at IS NULL AND stripe_subscription_id IS NOT NULL
        AND created_at < $1::timestamptz`,
    [new Date(now.getTime() - 300 * DAY_MS).toISOString()],
  );
  let sent = 0;
  for (const org of candidates) {
    const renew = renewalDate(org);
    const noticeFrom = jstDate(new Date(`${renew}T00:00:00+09:00`).getTime() - 30 * DAY_MS);
    if (today < noticeFrom || today >= renew) continue;
    const [claimed] = await db.query('UPDATE organizations SET renewal_notice_at = now() WHERE id = $1 AND renewal_notice_at IS NULL RETURNING id', [org.id]);
    if (!claimed) continue;
    const end = jstDate(new Date(`${renew}T00:00:00+09:00`).getTime() - DAY_MS);
    await notifyOwners(db, org.id, [{ type: 'text', text: CONTRACT_TEXTS.renewal(md(end), md(renew)) }], { push, log });
    sent += 1;
  }
  return { sent };
}

/** 管理コマンド「解約受付 契約番号」 */
export async function acceptCancellation(db, organizationId, { env, fetchImpl = fetch, push = null, log = console.error, now = new Date() }) {
  const [org] = await db.query('SELECT id, name, status, stripe_subscription_id FROM organizations WHERE id = $1', [organizationId]);
  if (!org) return CONTRACT_TEXTS.notFound(organizationId);
  if (org.status === 'canceled') return CONTRACT_TEXTS.alreadyEnded(org.id);
  if (!org.stripe_subscription_id) return CONTRACT_TEXTS.noStripe(org.id);
  if (!env.STRIPE_SECRET_KEY) return CONTRACT_TEXTS.noKey;
  const endAt = await scheduleCancellation({ secretKey: env.STRIPE_SECRET_KEY, fetchImpl, subscriptionId: org.stripe_subscription_id, now });
  await db.query('UPDATE organizations SET cancel_requested_at = now(), cancel_at = $2, updated_at = now() WHERE id = $1', [org.id, endAt.toISOString()]);
  // 「〇日まで使える」は、終わる日時の前の日まで
  const lastDay = md(jstDate(endAt.getTime() - 1000));
  if (push) await notifyOwners(db, org.id, [{ type: 'text', text: CONTRACT_TEXTS.canceledMember(lastDay) }], { push, log });
  return CONTRACT_TEXTS.canceledAdmin(org.id, org.name, lastDay);
}

/** 管理コマンド「解約取消 契約番号」 */
export async function undoCancellationCommand(db, organizationId, { env, fetchImpl = fetch }) {
  const [org] = await db.query('SELECT id, name, status, stripe_subscription_id, cancel_at FROM organizations WHERE id = $1', [organizationId]);
  if (!org) return CONTRACT_TEXTS.notFound(organizationId);
  if (org.status === 'canceled') return CONTRACT_TEXTS.alreadyEnded(org.id);
  if (!org.cancel_at) return CONTRACT_TEXTS.notCanceled(org.id);
  if (!env.STRIPE_SECRET_KEY) return CONTRACT_TEXTS.noKey;
  await undoCancellation({ secretKey: env.STRIPE_SECRET_KEY, fetchImpl, subscriptionId: org.stripe_subscription_id });
  await db.query('UPDATE organizations SET cancel_requested_at = NULL, cancel_at = NULL, updated_at = now() WHERE id = $1', [org.id]);
  return CONTRACT_TEXTS.undoneAdmin(org.id, org.name);
}
