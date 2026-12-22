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
  {
    version: 4,
    name: 'karte',
    statements: [
      // 事業所カルテ：事業所の特徴・メモ
      'ALTER TABLE facilities ADD COLUMN features text',
      'ALTER TABLE facilities ADD COLUMN notes text',
      // 求人（事業所ごと。原稿のもとになる情報）
      `CREATE TABLE job_postings (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        facility_id integer NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
        job_type text NOT NULL,
        employment_type text,
        salary text,
        work_hours text,
        holidays text,
        duties text,
        requirements text,
        welcomed text,
        benefits text,
        training text,
        target_persona text,
        notes text,
        status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'stopped')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      'CREATE INDEX job_postings_facility_id_idx ON job_postings (facility_id)',
      // スタッフの声（打ち合わせで聞き取った実際の声だけ。qa は [{q, a}]）
      `CREATE TABLE staff_voices (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        facility_id integer NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
        initials text NOT NULL,
        age_band text,
        job_type text,
        years text,
        qa jsonb NOT NULL DEFAULT '[]',
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      'CREATE INDEX staff_voices_facility_id_idx ON staff_voices (facility_id)',
      // 頭脳がつくった原稿（12項目）。issues は直すもの、needs_confirmation は会員に確かめる項目
      `CREATE TABLE manuscripts (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        job_posting_id integer NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
        fields jsonb NOT NULL,
        issues jsonb NOT NULL DEFAULT '[]',
        needs_confirmation jsonb NOT NULL DEFAULT '[]',
        model text,
        usage jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      'CREATE INDEX manuscripts_job_posting_id_idx ON manuscripts (job_posting_id, id DESC)',
      // 頭脳の仕事（数分かかるものは、ここに記録して後ろで動かす）
      `CREATE TABLE brain_jobs (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        kind text NOT NULL,
        job_posting_id integer REFERENCES job_postings(id) ON DELETE CASCADE,
        requested_by text,
        status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
        manuscript_id integer REFERENCES manuscripts(id) ON DELETE SET NULL,
        error text,
        created_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz,
        finished_at timestamptz
      )`,
    ],
  },
  {
    version: 5,
    name: 'revisions_and_card',
    statements: [
      // 最大品質の頭脳の仕事は Message Batches API に出す。batch_id で結果を受け取り、checked_at で確かめる間隔をあける
      'ALTER TABLE brain_jobs ADD COLUMN batch_id text, ADD COLUMN checked_at timestamptz',
      // 会員がLINEで頼んだ原稿の見直し。proposing（案をつくっている）→ proposed（案を送った）→ queued（反映待ち）→ applied（反映した）
      `CREATE TABLE revision_requests (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        job_posting_id integer NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
        base_manuscript_id integer REFERENCES manuscripts(id) ON DELETE SET NULL,
        field_key text NOT NULL,
        reason text NOT NULL,
        requested_by text NOT NULL,
        status text NOT NULL DEFAULT 'proposing' CHECK (status IN ('proposing', 'proposed', 'queued', 'applied', 'canceled', 'failed')),
        options jsonb NOT NULL DEFAULT '[]',
        chosen_index integer,
        chosen_text text,
        chosen_by text,
        result_manuscript_id integer REFERENCES manuscripts(id) ON DELETE SET NULL,
        error text,
        usage jsonb,
        batch_id text,
        checked_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        proposed_at timestamptz,
        chosen_at timestamptz,
        applied_at timestamptz,
        applied_by text
      )`,
      'CREATE INDEX revision_requests_org_idx ON revision_requests (organization_id, id DESC)',
      // 同じ求人の同じ項目は、案をつくっている最中に二重に頼めない
      `CREATE UNIQUE INDEX revision_requests_one_proposing_idx ON revision_requests (job_posting_id, field_key) WHERE status = 'proposing'`,
      // カードの変更ページへの期限つきリンク
      `CREATE TABLE card_links (
        token text PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        created_by text,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
    ],
  },
  {
    version: 6,
    name: 'brain_effort',
    statements: [
      // つくり直したときの effort（最大品質で上限に届いて切れたら、1段下げて1回だけつくり直す）
      'ALTER TABLE brain_jobs ADD COLUMN effort text',
      'ALTER TABLE revision_requests ADD COLUMN effort text',
    ],
  },
  {
    version: 7,
    name: 'reports_and_refresh',
    statements: [
      // 毎週の数字（求人ごと・媒体ごと・週ごと。週は日曜はじまりの日〜土）。取れない数字は NULL。
      // 実行システム（VPS）ができるまでは運営がカルテで入れ（manual）、できたら実行システムが入れる（executor）
      `CREATE TABLE job_metrics (
        job_posting_id integer NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
        media text NOT NULL CHECK (media IN ('jobmedley', 'airwork')),
        week_start date NOT NULL CHECK (extract(dow FROM week_start) = 0),
        impressions integer CHECK (impressions >= 0),
        views integer CHECK (views >= 0),
        apply_starts integer CHECK (apply_starts >= 0),
        applications integer CHECK (applications >= 0),
        cost integer CHECK (cost >= 0),
        scouts_sent integer CHECK (scouts_sent >= 0),
        scout_replies integer CHECK (scout_replies >= 0),
        source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'executor')),
        updated_by text,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (job_posting_id, media, week_start)
      )`,
      // 媒体で最後に原稿を直した日（新着表示の対象から外す判断に使う。新着表示のための1文字の変更は数えない）
      'ALTER TABLE job_postings ADD COLUMN last_edited_at date',
      // 新着表示：最後に新着にした日時と、次は文末の全角スペースを足すか（false）消すか（true）。毎月交互
      'ALTER TABLE job_postings ADD COLUMN refreshed_at timestamptz',
      'ALTER TABLE job_postings ADD COLUMN refresh_remove boolean NOT NULL DEFAULT false',
      // 新着表示で1文字を変える欄（初回のテストで決めて固定）と、初期設計の打ち合わせのチェックリスト（{ 項目: 'YYYY-MM-DD' }）
      "ALTER TABLE organizations ADD COLUMN refresh_field text NOT NULL DEFAULT 'duties'",
      "ALTER TABLE organizations ADD COLUMN onboarding jsonb NOT NULL DEFAULT '{}'",
      // 改善案の出どころ（member＝会員の依頼、weekly＝週次の効果不良、monthly＝毎月の見直し）、頭脳に渡した数字と時期、頭脳の見立て
      "ALTER TABLE revision_requests ADD COLUMN origin text NOT NULL DEFAULT 'member' CHECK (origin IN ('member', 'weekly', 'monthly'))",
      'ALTER TABLE revision_requests ADD COLUMN context text',
      'ALTER TABLE revision_requests ADD COLUMN insight text',
      // 週次レポート（契約ごと・週ごとに1回だけ送る。行を先に入れた実行だけが送る）
      `CREATE TABLE weekly_reports (
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        week_start date NOT NULL,
        status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
        body text,
        poor_job_ids jsonb NOT NULL DEFAULT '[]',
        error text,
        created_at timestamptz NOT NULL DEFAULT now(),
        sent_at timestamptz,
        PRIMARY KEY (organization_id, week_start)
      )`,
      // 毎月の配信（契約ごと・月ごと。month は対象の月の1日）。月報・見直し案・新着表示の案内を1回の配信にまとめる
      `CREATE TABLE monthly_runs (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        month date NOT NULL CHECK (extract(day FROM month) = 1),
        status text NOT NULL DEFAULT 'preparing' CHECK (status IN ('preparing', 'sending', 'sent', 'failed')),
        report jsonb NOT NULL DEFAULT '{}',
        insights jsonb,
        insights_error text,
        batch_id text,
        checked_at timestamptz,
        effort text,
        usage jsonb,
        refresh_job_ids jsonb NOT NULL DEFAULT '[]',
        refresh_answer text CHECK (refresh_answer IN ('ok', 'skip')),
        refresh_answered_by text,
        refresh_answered_at timestamptz,
        refresh_done_job_ids jsonb,
        refresh_done_by text,
        refresh_done_at timestamptz,
        error text,
        created_at timestamptz NOT NULL DEFAULT now(),
        sent_at timestamptz,
        UNIQUE (organization_id, month)
      )`,
      'ALTER TABLE revision_requests ADD COLUMN monthly_run_id integer REFERENCES monthly_runs(id) ON DELETE SET NULL',
    ],
  },
  {
    version: 8,
    name: 'plans_and_renewal',
    statements: [
      // 支払い方（monthly＝毎月払い、annual＝1年分まとめて払い）。paid_through は1年分で払い済みの最後の日（13か月目から毎月の自動更新）
      "ALTER TABLE organizations ADD COLUMN plan text NOT NULL DEFAULT 'monthly' CHECK (plan IN ('monthly', 'annual'))",
      'ALTER TABLE organizations ADD COLUMN paid_through date',
      // 満了の30日前の更新のお知らせを送った日時と、解約を受け付けた日時・終わる日時
      'ALTER TABLE organizations ADD COLUMN renewal_notice_at timestamptz',
      'ALTER TABLE organizations ADD COLUMN cancel_requested_at timestamptz',
      'ALTER TABLE organizations ADD COLUMN cancel_at timestamptz',
    ],
  },
  {
    version: 9,
    name: 'bundled_requests',
    statements: [
      // 会員の見直しの依頼（1回＝1つの求人。原稿・スカウトの作戦・送る相手をまとめて書ける。文がなければ「おまかせ」）。
      // working（案をつくっている）→ done（案を送った）／forwarded（案にする内容がなく、担当へ回した。回数に数えない）／failed
      `CREATE TABLE member_requests (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        job_posting_id integer NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
        base_manuscript_id integer REFERENCES manuscripts(id) ON DELETE SET NULL,
        requested_by text NOT NULL,
        instruction text,
        request_key text NOT NULL,
        status text NOT NULL DEFAULT 'working' CHECK (status IN ('working', 'done', 'forwarded', 'failed')),
        note text,
        admin_note text,
        error text,
        usage jsonb,
        batch_id text,
        checked_at timestamptz,
        effort text,
        created_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz
      )`,
      'CREATE INDEX member_requests_org_idx ON member_requests (organization_id, id DESC)',
      // 同じ求人の依頼は、案をつくっている最中に二重に受け付けない
      `CREATE UNIQUE INDEX member_requests_one_working_idx ON member_requests (job_posting_id) WHERE status = 'working'`,
      // 依頼からできた案（項目ごとに1行。スカウトの作戦と送る相手は field_key = 'scout'）
      'ALTER TABLE revision_requests ADD COLUMN member_request_id integer REFERENCES member_requests(id) ON DELETE CASCADE',
      // 依頼の下書き（求人を選んでから［この内容で頼む］までに送られた文をためる。1人1つ）
      `CREATE TABLE request_drafts (
        line_user_id text PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        job_posting_id integer NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
        body text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      // スカウトの作戦（誰に何を推すか）と送る相手の条件（打ち合わせで決め、依頼で変える）
      'ALTER TABLE job_postings ADD COLUMN scout_plan text',
    ],
  },
  {
    version: 10,
    name: 'consult',
    statements: [
      // ［相談する］の受付（1人1つ。最後のやりとりから60分）と、相談のやりとり（頭脳に前の流れを渡す・使用額を数える）
      `CREATE TABLE consult_sessions (
        line_user_id text PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        topic text,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE consult_messages (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        line_user_id text NOT NULL,
        role text NOT NULL CHECK (role IN ('user', 'assistant')),
        content text NOT NULL,
        escalated boolean NOT NULL DEFAULT false,
        usage jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      'CREATE INDEX consult_messages_user_idx ON consult_messages (line_user_id, id DESC)',
      'CREATE INDEX consult_messages_org_idx ON consult_messages (organization_id, created_at)',
    ],
  },
  {
    version: 11,
    name: 'scouts',
    statements: [
      // スカウト文づくりの記録（求職者のプロフィールと文そのものは残さない。指示書16章：残すのは日時・求人・切り口だけ）
      `CREATE TABLE scout_drafts (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        job_posting_id integer NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
        angle text,
        created_by text,
        usage jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      'CREATE INDEX scout_drafts_org_idx ON scout_drafts (organization_id, created_at)',
      // 毎月のスカウトの作戦（求人ごと。推すポイント3つと層ごとの切り口。会員が選ぶか、見せてから3日で使う）
      `CREATE TABLE scout_strategies (
        id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        job_posting_id integer NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
        monthly_run_id integer REFERENCES monthly_runs(id) ON DELETE CASCADE,
        status text NOT NULL DEFAULT 'proposing' CHECK (status IN ('proposing', 'proposed', 'adopted', 'dropped', 'failed')),
        strategy jsonb,
        context text,
        batch_id text,
        effort text,
        checked_at timestamptz,
        usage jsonb,
        error text,
        shown_at timestamptz,
        adopted_at timestamptz,
        adopted_by text,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (monthly_run_id, job_posting_id)
      )`,
      'CREATE INDEX scout_strategies_job_idx ON scout_strategies (job_posting_id, status)',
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
