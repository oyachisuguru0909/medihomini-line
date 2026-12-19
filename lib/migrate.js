// データベースの表のつくり（版ごと）。
// 一度本番に入った版は書き換えない。変更は、新しい版を末尾に足す。

export const MIGRATIONS = [
  {
    version: 1,
    name: 'members',
    statements: [
      // 契約（法人ごと。1契約で1〜3事業所）
      `CREATE TABLE organizations (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        name text NOT NULL,
        status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'canceled')),
        airwork_option boolean NOT NULL DEFAULT false,
        stripe_customer_id text UNIQUE,
        stripe_subscription_id text UNIQUE,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      // 事業所（OPEN前の事業所は、原稿にスタッフの声を入れない）
      `CREATE TABLE facilities (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name text NOT NULL,
        service_type text,
        prefecture text,
        city text,
        pre_opening boolean NOT NULL DEFAULT false,
        opening_date date,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      'CREATE INDEX facilities_organization_id_idx ON facilities (organization_id)',
      // LINEの友だち（見込み客も会員も）。会員なら契約と役割（代表者・担当者）が入る
      `CREATE TABLE line_users (
        line_user_id text PRIMARY KEY,
        display_name text,
        organization_id integer REFERENCES organizations(id),
        role text CHECK (role IN ('owner', 'staff')),
        followed_at timestamptz,
        unfollowed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT line_users_membership CHECK ((organization_id IS NULL) = (role IS NULL))
      )`,
      'CREATE INDEX line_users_organization_id_idx ON line_users (organization_id)',
      // 招待（code 列は招待リンクの合言葉。1回だけ使える。期限つき）
      `CREATE TABLE invites (
        code text PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        role text NOT NULL CHECK (role IN ('owner', 'staff')),
        created_by text,
        expires_at timestamptz NOT NULL,
        used_by text,
        used_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      'CREATE INDEX invites_organization_id_idx ON invites (organization_id)',
    ],
  },
  {
    version: 2,
    name: 'settings',
    statements: [
      // 仕組みの設定（会員用リッチメニューのIDなど）。value はJSONの文字列
      `CREATE TABLE settings (
        key text PRIMARY KEY,
        value text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
    ],
  },
  {
    version: 3,
    name: 'terms_agreement',
    statements: [
      // 申し込みのときに同意した規約の版と日時（同意の記録）
      'ALTER TABLE organizations ADD COLUMN terms_version text',
      'ALTER TABLE organizations ADD COLUMN terms_agreed_at timestamptz',
    ],
  },
];

async function appliedVersions(db) {
  const rows = await db.query('SELECT version FROM schema_migrations');
  return new Set(rows.map((r) => Number(r.version)));
}

/**
 * まだ入っていない版を、古い順に1つずつ入れる。版ごとに「全部成功」か「全部取り消し」。
 * デプロイが同時に2つ走っても、ロックで順番待ちになり、二重には入らない。
 * @param {{ query: Function, transaction: Function }} db
 * @returns {Promise<number[]>} 今回入れた版
 */
export async function migrate(db, migrations = MIGRATIONS, log = () => {}) {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version integer PRIMARY KEY,
    name text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const applied = await appliedVersions(db);
  const done = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(m.version)) continue;
    try {
      await db.transaction([
        { text: 'SELECT pg_advisory_xact_lock(727101)' },
        ...m.statements.map((text) => ({ text })),
        { text: 'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', params: [m.version, m.name] },
      ]);
    } catch (err) {
      // 同時に走った別のデプロイが先に入れていたなら、それでよい
      if ((await appliedVersions(db)).has(m.version)) continue;
      throw err;
    }
    done.push(m.version);
    log(`データベースを更新しました（版${m.version} ${m.name}）`);
  }
  return done;
}
