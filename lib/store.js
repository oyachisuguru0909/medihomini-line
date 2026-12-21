// データベースの読み書き。文に値を直接つながず、必ず $1, $2 … で渡す。
import { generateToken } from './invite.js';

/** 招待の有効日数 */
export const INVITE_DAYS = { owner: 30, staff: 7 };

export async function recordFollow(db, userId, displayName) {
  await db.query(
    `INSERT INTO line_users (line_user_id, display_name, followed_at)
     VALUES ($1, $2, now())
     ON CONFLICT (line_user_id) DO UPDATE SET
       display_name = COALESCE(EXCLUDED.display_name, line_users.display_name),
       followed_at = now(),
       unfollowed_at = NULL,
       updated_at = now()`,
    [userId, displayName ?? null],
  );
}

export async function recordUnfollow(db, userId) {
  await db.query(
    `INSERT INTO line_users (line_user_id, unfollowed_at)
     VALUES ($1, now())
     ON CONFLICT (line_user_id) DO UPDATE SET unfollowed_at = now(), updated_at = now()`,
    [userId],
  );
}

/** 会員なら契約と役割を返す。会員でなければ null。 */
export async function findMember(db, userId) {
  const [row] = await db.query(
    `SELECT u.line_user_id, u.display_name, u.role, u.organization_id,
            o.name AS organization_name, o.status AS organization_status
       FROM line_users u
       JOIN organizations o ON o.id = u.organization_id
      WHERE u.line_user_id = $1`,
    [userId],
  );
  return row ?? null;
}

export async function createOrganization(db, name) {
  const [row] = await db.query('INSERT INTO organizations (name) VALUES ($1) RETURNING id, name', [name]);
  return row;
}

export async function findOrganization(db, id) {
  const [row] = await db.query('SELECT id, name, status FROM organizations WHERE id = $1', [id]);
  return row ?? null;
}

export async function listOrganizations(db, limit = 20) {
  return db.query(
    `SELECT o.id, o.name, o.status,
            count(u.line_user_id) FILTER (WHERE u.role = 'owner')::int AS owners,
            count(u.line_user_id) FILTER (WHERE u.role = 'staff')::int AS staff
       FROM organizations o
       LEFT JOIN line_users u ON u.organization_id = o.id
      GROUP BY o.id
      ORDER BY o.id DESC
      LIMIT $1`,
    [limit],
  );
}

/**
 * 申し込み（Stripeの支払い完了）から、契約・事業所・代表者をつくる。
 * Stripeは同じ通知を何度か送ることがあるので、同じ契約（サブスクのID）なら二重につくらない。
 * @returns {Promise<{ organizationId: number, created: boolean, owner: boolean }>}
 */
export async function createContractFromCheckout(
  db,
  { lineUserId, displayName, orgName, facilityName, customerId, subscriptionId, plan = 'monthly', paidThrough = null, termsVersion = null, termsAgreedAt = null },
) {
  const inserted = await db.query(
    `INSERT INTO organizations (name, stripe_customer_id, stripe_subscription_id, terms_version, terms_agreed_at, plan, paid_through)
     VALUES ($1, $2, $3, $4, $5, $6, $7::date)
     ON CONFLICT (stripe_subscription_id) DO NOTHING
     RETURNING id`,
    [orgName, customerId, subscriptionId, termsVersion, termsAgreedAt, plan, paidThrough],
  );
  let organizationId = inserted[0]?.id;
  const created = Boolean(organizationId);
  if (!created) {
    const [row] = await db.query('SELECT id FROM organizations WHERE stripe_subscription_id = $1', [subscriptionId]);
    organizationId = row.id;
  } else if (facilityName) {
    await db.query('INSERT INTO facilities (organization_id, name) VALUES ($1, $2)', [organizationId, facilityName]);
  }

  // まだどの契約にも入っていなければ、代表者にする（すでに会員なら変えない）
  const owner = await db.query(
    `INSERT INTO line_users (line_user_id, display_name, organization_id, role)
     VALUES ($1, $2, $3, 'owner')
     ON CONFLICT (line_user_id) DO UPDATE SET
       organization_id = EXCLUDED.organization_id,
       role = 'owner',
       display_name = COALESCE(EXCLUDED.display_name, line_users.display_name),
       updated_at = now()
     WHERE line_users.organization_id IS NULL
     RETURNING line_user_id`,
    [lineUserId, displayName ?? null, organizationId],
  );
  const [member] = await db.query('SELECT organization_id FROM line_users WHERE line_user_id = $1', [lineUserId]);
  return { organizationId, created, owner: owner.length > 0 || member?.organization_id === organizationId };
}

/** 支払いの状態に合わせて契約の状態を変える（Stripeの顧客IDで探す）。変えた契約のIDを返す */
export async function setOrganizationStatusByCustomer(db, customerId, status, { onlyFrom } = {}) {
  const rows = await db.query(
    `UPDATE organizations SET status = $2, updated_at = now()
      WHERE stripe_customer_id = $1 AND ($3::text IS NULL OR status = $3)
      RETURNING id`,
    [customerId, status, onlyFrom ?? null],
  );
  return rows.map((r) => r.id);
}

/** 会員の登録を外す（管理者が自分の登録を外してテストし直すとき用） */
export async function removeMembership(db, userId) {
  const rows = await db.query(
    `UPDATE line_users SET organization_id = NULL, role = NULL, updated_at = now()
      WHERE line_user_id = $1 AND organization_id IS NOT NULL
      RETURNING line_user_id`,
    [userId],
  );
  return rows.length > 0;
}

/** 会員全員のLINEのユーザーID（会員用リッチメニューをまとめて切り替えるとき用） */
export async function listMemberUserIds(db) {
  const rows = await db.query(
    'SELECT line_user_id FROM line_users WHERE organization_id IS NOT NULL ORDER BY created_at',
  );
  return rows.map((r) => r.line_user_id);
}

export async function getSetting(db, key) {
  const [row] = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return row ? JSON.parse(row.value) : null;
}

export async function setSetting(db, key, value) {
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
}

export async function listMembers(db, organizationId) {
  return db.query(
    `SELECT line_user_id, display_name, role
       FROM line_users
      WHERE organization_id = $1
      ORDER BY (role = 'owner') DESC, created_at`,
    [organizationId],
  );
}

/** 招待をつくる（code 列には招待リンクの合言葉が入る）。万一重なったら作り直す。 */
export async function createInvite(db, { organizationId, role, createdBy = null, generate = generateToken }) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const [row] = await db.query(
        `INSERT INTO invites (code, organization_id, role, created_by, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(days => $5::int))
         RETURNING code, organization_id, role, expires_at`,
        [generate(), organizationId, role, createdBy, INVITE_DAYS[role]],
      );
      return row;
    } catch (err) {
      if (err?.code === '23505') continue; // 同じ合言葉がすでにあった
      throw err;
    }
  }
  throw new Error('招待をつくれませんでした');
}

export async function findInvite(db, code) {
  const [row] = await db.query(
    `SELECT i.code, i.role, i.organization_id, i.expires_at, i.used_by, i.used_at,
            (i.expires_at <= now()) AS expired,
            o.name AS organization_name, o.status AS organization_status
       FROM invites i
       JOIN organizations o ON o.id = i.organization_id
      WHERE i.code = $1`,
    [code],
  );
  return row ?? null;
}

/**
 * 招待を使って会員にする（招待を使用済みにする処理と、会員にする処理を1回で行う）。
 * 未使用・期限内・まだどの契約にも入っていない人のときだけ成功する。
 * @returns {Promise<{ organization_id: number, role: string } | null>}
 */
export async function redeemInvite(db, { code, userId, displayName = null }) {
  const [row] = await db.query(
    `WITH inv AS (
       UPDATE invites SET used_by = $2, used_at = now()
        WHERE code = $1
          AND used_at IS NULL
          AND expires_at > now()
          AND NOT EXISTS (
            SELECT 1 FROM line_users WHERE line_user_id = $2 AND organization_id IS NOT NULL
          )
       RETURNING organization_id, role
     )
     INSERT INTO line_users (line_user_id, display_name, organization_id, role)
     SELECT $2, $3, organization_id, role FROM inv
     ON CONFLICT (line_user_id) DO UPDATE SET
       organization_id = EXCLUDED.organization_id,
       role = EXCLUDED.role,
       display_name = COALESCE(EXCLUDED.display_name, line_users.display_name),
       updated_at = now()
     RETURNING organization_id, role`,
    [code, userId, displayName],
  );
  return row ?? null;
}
