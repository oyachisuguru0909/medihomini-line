// AIの使用額（契約ごと・日本時間の月ごと）。Opus 5.5のバッチ料金（入力2ドル・出力10ドル／100万トークン、1ドル155円）で概算する
// （相談の答えに使うSonnet 5.5のふつうの料金も、入力2ドル・出力10ドルで同じ）。
// - 会員からの依頼は回数で区切る（見直しは月4回。1回の依頼に原稿・スカウトをまとめて書ける。lib/requests.js・lib/revisions.js）
// - 仕組みから送る改善案（週次の効果不良・毎月の見直し）は、契約ごとの月の上限金額に届いたら、その月は止める
//   （上限は環境変数 BRAIN_MONTHLY_BUDGET_YEN。はじめは1,500円）。会員からの依頼と月報は止めない
// - 8割を超えたとき・上限に届いたときは、運営に1回ずつ知らせる。会員に金額は見せない
import { jstToday } from './weeks.js';

export const DEFAULT_MONTHLY_BUDGET_YEN = 1500;
const USD_YEN = 155;
const PRICE = { input: 2, output: 10 }; // ドル／100万トークン（バッチ）

/** 1回分の使用量（usage）→ 円 */
export function usageYen(u) {
  if (!u) return 0;
  const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) * 0.1;
  return ((input * PRICE.input + (u.output_tokens || 0) * PRICE.output) / 1e6) * USD_YEN;
}

export function budgetYen(env = {}) {
  const n = Number(env.BRAIN_MONTHLY_BUDGET_YEN);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MONTHLY_BUDGET_YEN;
}

const monthStart = (now) => `${jstToday(now).slice(0, 7)}-01T00:00:00+09:00`;

/** 今月（日本時間）の使用額（円）。原稿・改善案・会員の依頼・相談の答え・月報の総括をすべて足す */
export async function monthSpendYen(db, organizationId, now = new Date()) {
  const rows = await db.query(
    `SELECT usage FROM revision_requests WHERE organization_id = $1 AND usage IS NOT NULL AND created_at >= $2::timestamptz
     UNION ALL
     SELECT usage FROM member_requests WHERE organization_id = $1 AND usage IS NOT NULL AND created_at >= $2::timestamptz
     UNION ALL
     SELECT usage FROM consult_messages WHERE organization_id = $1 AND usage IS NOT NULL AND created_at >= $2::timestamptz
     UNION ALL
     SELECT usage FROM monthly_runs WHERE organization_id = $1 AND usage IS NOT NULL AND created_at >= $2::timestamptz
     UNION ALL
     SELECT m.usage FROM manuscripts m
       JOIN job_postings j ON j.id = m.job_posting_id JOIN facilities f ON f.id = j.facility_id
      WHERE f.organization_id = $1 AND m.usage IS NOT NULL AND m.created_at >= $2::timestamptz`,
    [organizationId, monthStart(now)],
  );
  return Math.round(rows.reduce((sum, r) => sum + usageYen(r.usage), 0));
}

/** 仕組みからの改善案をつくってよいか（今月の使用額が上限より下か） */
export async function systemBudgetOk(db, organizationId, { env = {}, now = new Date() } = {}) {
  return (await monthSpendYen(db, organizationId, now)) < budgetYen(env);
}

/**
 * 使用額が上限の8割・上限に届いた契約を、運営に1回ずつ知らせる（定期実行から。1時間に1回まで調べる）。
 * @param {{ force?: boolean }} opts force：1時間に1回の間引きをしない（テスト用）
 */
export async function checkUsageAlerts(db, { now = new Date(), env = {}, push = null, log = console.error, force = false } = {}) {
  const admins = (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);
  if (!push || !admins.length) return { alerts: 0 };
  if (!force) {
    const [go] = await db.query(
      `INSERT INTO settings (key, value) VALUES ('usage_check', 'x')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       WHERE settings.updated_at < now() - interval '50 minutes' RETURNING key`,
    );
    if (!go) return { alerts: 0, skipped: true };
  }
  const month = jstToday(now).slice(0, 7);
  const budget = budgetYen(env);
  const orgs = await db.query("SELECT id, name FROM organizations WHERE status = 'active' ORDER BY id");
  let alerts = 0;
  for (const org of orgs) {
    const spent = await monthSpendYen(db, org.id, now);
    const level = spent >= budget ? 100 : spent >= budget * 0.8 ? 80 : 0;
    if (!level) continue;
    const [claimed] = await db.query(
      "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key",
      [`usage_alert${level}:${org.id}:${month}`, String(spent)],
    );
    if (!claimed) continue;
    const msg =
      level === 100
        ? `【AIの使用額のお知らせ】${org.name}（契約#${org.id}）\n今月の使用額が上限に届きました（約${spent}円／上限${budget}円）。今月は、仕組みからの改善案（週次・毎月の見直し）を止めます。会員からの依頼（月4回まで）と月報は止めません。`
        : `【AIの使用額のお知らせ】${org.name}（契約#${org.id}）\n今月の使用額が上限の8割を超えました（約${spent}円／上限${budget}円）。上限に届くと、今月は仕組みからの改善案を止めます。`;
    await Promise.all(admins.map((id) => push(id, [{ type: 'text', text: msg }]).catch(log)));
    alerts += 1;
  }
  return { alerts };
}
