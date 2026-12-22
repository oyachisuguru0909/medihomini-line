// 事業所カルテ（事業所・求人・スタッフの声・原稿）の読み書き。
// 打ち合わせで聞いたことを、管理者（OMINAS）がカルテのページから入れる。頭脳はここから原稿をつくる。

export const SERVICE_TYPES = [
  '放課後等デイサービス',
  '児童発達支援',
  '就労継続支援B型',
  '就労継続支援A型',
  '就労移行支援',
  '生活介護',
  'グループホーム',
  '相談支援',
  'その他',
];
export const EMPLOYMENT_TYPES = ['正職員', 'パート・アルバイト', '契約職員', '業務委託'];
export const JOB_STATUSES = ['draft', 'active', 'stopped'];
export const INITIALS_RE = /^[A-Z]\.[A-Z]$/;

/** 初期設計の打ち合わせのチェックリスト（設計書の「初期設計の打ち合わせのチェックリスト」） */
export const ONBOARDING = [
  { key: 'manuscript', label: '原稿をつくった（カルテの［原稿をつくる］）' },
  { key: 'voices', label: 'スタッフの声を聞き取った（2名分。オープン前の事業所は不要）' },
  { key: 'mediaUser', label: 'ジョブメドレーにOMINAS用の担当者を追加してもらった' },
  { key: 'twoFactor', label: '2段階認証のコードの受け先を設定した' },
  { key: 'reviewMail', label: '審査メールの転送を設定した' },
  { key: 'line', label: '担当者のLINE登録を案内した（代表者の［担当者を招待］）' },
  { key: 'scout', label: 'スカウトの作戦と送る相手の条件を決めた' },
  { key: 'posted', label: '原稿をジョブメドレーに掲載した（求人を「掲載中」にする）' },
];

/** 新着表示で文末の1文字を変えてよい欄（条件の欄は選ばせない） */
export const REFRESH_FIELDS = ['duties', 'appeal', 'training', 'benefits', 'welcome', 'selection'];

const METRIC_WEEKS = 10; // カルテに出す数字の週数

const clean = (v, max = 4000) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().slice(0, max);
  return s === '' ? null : s;
};

export class KarteError extends Error {}

/** カルテのページ（管理者用のLIFF）のURL */
export const karteUrl = (env) => (env.LIFF_ADMIN_ID ? `https://liff.line.me/${env.LIFF_ADMIN_ID}` : null);

/** 'YYYY-MM' または 'YYYY-MM-DD' → 'YYYY-MM-01'（オープン予定月） */
function monthToDate(v) {
  const s = clean(v, 10);
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})(?:-\d{2})?$/);
  if (!m) throw new KarteError('オープン予定の月の書き方が違います（例：2027-04）');
  return `${m[1]}-${m[2]}-01`;
}

/** カルテ全体（契約 → 事業所 → 求人・スタッフの声）。管理者のページで使う */
export async function getKarte(db) {
  const [orgs, facilities, jobs, voices, latest, metrics, weekly, monthly, strategies] = await Promise.all([
    db.query('SELECT id, name, status, airwork_option, onboarding, refresh_field FROM organizations ORDER BY id DESC'),
    db.query(
      `SELECT id, organization_id, name, service_type, prefecture, city, pre_opening,
              to_char(opening_date, 'YYYY-MM') AS opening_month, features, notes
         FROM facilities ORDER BY id`,
    ),
    db.query(
      `SELECT id, facility_id, job_type, employment_type, salary, work_hours, holidays, duties, requirements,
              welcomed, benefits, training, target_persona, notes, status,
              last_edited_at::text AS last_edited_at, refreshed_at, refresh_remove, scout_plan
         FROM job_postings ORDER BY id`,
    ),
    db.query('SELECT id, facility_id, initials, age_band, job_type, years, qa FROM staff_voices ORDER BY id'),
    db.query('SELECT DISTINCT ON (job_posting_id) job_posting_id, id FROM manuscripts ORDER BY job_posting_id, id DESC'),
    db.query(
      `SELECT job_posting_id, media, week_start::text AS week_start, impressions, views, apply_starts, applications, cost,
              scouts_sent, scout_replies, source
         FROM job_metrics WHERE week_start >= (now() AT TIME ZONE 'Asia/Tokyo')::date - $1::int * 7
        ORDER BY week_start DESC`,
      [METRIC_WEEKS + 1],
    ),
    db.query(
      `SELECT organization_id, week_start::text AS week_start, status, error, sent_at
         FROM weekly_reports WHERE week_start >= (now() AT TIME ZONE 'Asia/Tokyo')::date - 35 ORDER BY week_start DESC`,
    ),
    db.query(
      `SELECT id, organization_id, to_char(month, 'YYYY-MM') AS month, status, error, insights_error, (insights IS NOT NULL) AS has_insights,
              refresh_answer, refresh_done_at, sent_at, created_at
         FROM monthly_runs WHERE month >= (now() AT TIME ZONE 'Asia/Tokyo')::date - 100 ORDER BY month DESC`,
    ),
    // 毎月のスカウトの作戦（求人ごとに最新の1つ。返事待ち・使うことになったもの）
    db.query(
      `SELECT DISTINCT ON (job_posting_id) job_posting_id, id, status, strategy, adopted_by, adopted_at, shown_at, created_at
         FROM scout_strategies WHERE status IN ('proposed', 'adopted') AND created_at > now() - interval '62 days'
        ORDER BY job_posting_id, id DESC`,
    ),
  ]);
  const latestBy = Object.fromEntries(latest.map((r) => [r.job_posting_id, r.id]));
  const strategyBy = Object.fromEntries(strategies.map((r) => [r.job_posting_id, r]));
  return orgs.map((o) => ({
    ...o,
    weekly: weekly.filter((w) => w.organization_id === o.id),
    monthly: monthly.filter((m) => m.organization_id === o.id),
    facilities: facilities
      .filter((f) => f.organization_id === o.id)
      .map((f) => ({
        ...f,
        jobs: jobs
          .filter((j) => j.facility_id === f.id)
          .map((j) => ({ ...j, latest_manuscript_id: latestBy[j.id] ?? null, metrics: metrics.filter((m) => m.job_posting_id === j.id), strategy: strategyBy[j.id] ?? null })),
        voices: voices.filter((v) => v.facility_id === f.id),
      })),
  }));
}

/** 契約の設定：打ち合わせのチェックリスト（チェックした日を残す）と、新着表示で1文字を変える欄 */
export async function saveOrgSettings(db, { organizationId, onboarding, refreshField }) {
  const id = Number(organizationId);
  const [org] = await db.query('SELECT id, onboarding FROM organizations WHERE id = $1', [id]);
  if (!org) throw new KarteError('契約が見つかりません');
  const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  const prev = org.onboarding ?? {};
  const next = {};
  for (const { key } of ONBOARDING) {
    const on = onboarding ? Boolean(onboarding[key]) : Boolean(prev[key]);
    if (on) next[key] = prev[key] || today;
  }
  const field = refreshField === undefined || refreshField === null || refreshField === '' ? null : String(refreshField);
  if (field && !REFRESH_FIELDS.includes(field)) throw new KarteError('新着表示で変える欄は、条件の欄以外から選んでください');
  const [row] = await db.query(
    'UPDATE organizations SET onboarding = $2::jsonb, refresh_field = COALESCE($3, refresh_field), updated_at = now() WHERE id = $1 RETURNING id, onboarding, refresh_field',
    [id, JSON.stringify(next), field],
  );
  return row;
}

/** 事業所を足す（id なし）・直す（id あり） */
export async function saveFacility(db, input) {
  const name = clean(input.name, 200);
  if (!name) throw new KarteError('事業所名を入れてください');
  const values = [
    name,
    clean(input.serviceType, 100),
    clean(input.prefecture, 20),
    clean(input.city, 100),
    Boolean(input.preOpening),
    input.preOpening ? monthToDate(input.openingMonth) : null,
    clean(input.features),
    clean(input.notes),
  ];
  if (input.id) {
    const rows = await db.query(
      `UPDATE facilities SET name = $2, service_type = $3, prefecture = $4, city = $5, pre_opening = $6,
              opening_date = $7, features = $8, notes = $9, updated_at = now()
        WHERE id = $1 RETURNING id`,
      [Number(input.id), ...values],
    );
    if (!rows.length) throw new KarteError('事業所が見つかりません');
    return rows[0];
  }
  if (!input.organizationId) throw new KarteError('契約を選んでください');
  const [row] = await db.query(
    `INSERT INTO facilities (organization_id, name, service_type, prefecture, city, pre_opening, opening_date, features, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [Number(input.organizationId), ...values],
  );
  return row;
}

/** 求人を足す（id なし）・直す（id あり） */
export async function saveJobPosting(db, input) {
  const jobType = clean(input.jobType, 100);
  if (!jobType) throw new KarteError('職種を入れてください');
  const status = JOB_STATUSES.includes(input.status) ? input.status : 'draft';
  const values = [
    jobType,
    clean(input.employmentType, 50),
    clean(input.salary),
    clean(input.workHours),
    clean(input.holidays),
    clean(input.duties),
    clean(input.requirements),
    clean(input.welcomed),
    clean(input.benefits),
    clean(input.training),
    clean(input.targetPersona),
    clean(input.notes),
    status,
  ];
  if (input.id) {
    const edited = clean(input.lastEditedAt, 10);
    if (edited && !/^\d{4}-\d{2}-\d{2}$/.test(edited)) throw new KarteError('原稿を最後に直した日の書き方が違います（例：2027-01-15）');
    const rows = await db.query(
      `UPDATE job_postings SET job_type = $2, employment_type = $3, salary = $4, work_hours = $5, holidays = $6,
              duties = $7, requirements = $8, welcomed = $9, benefits = $10, training = $11, target_persona = $12,
              notes = $13, status = $14, last_edited_at = CASE WHEN $16 THEN $15::date ELSE last_edited_at END,
              scout_plan = CASE WHEN $18 THEN $17 ELSE scout_plan END, updated_at = now()
        WHERE id = $1 RETURNING id`,
      [Number(input.id), ...values, edited, 'lastEditedAt' in input, clean(input.scoutPlan), 'scoutPlan' in input],
    );
    if (!rows.length) throw new KarteError('求人が見つかりません');
    return rows[0];
  }
  if (!input.facilityId) throw new KarteError('事業所を選んでください');
  const [row] = await db.query(
    `INSERT INTO job_postings (facility_id, job_type, employment_type, salary, work_hours, holidays, duties,
            requirements, welcomed, benefits, training, target_persona, notes, status, scout_plan)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [Number(input.facilityId), ...values, clean(input.scoutPlan)],
  );
  return row;
}

/** スタッフの声を足す（打ち合わせで聞いた実際の声。名前はイニシャル M.T の形） */
export async function addStaffVoice(db, input) {
  const initials = clean(input.initials, 10)?.toUpperCase();
  if (!initials || !INITIALS_RE.test(initials)) throw new KarteError('イニシャルは「M.T」の形で入れてください');
  const qa = (Array.isArray(input.qa) ? input.qa : [])
    .map((x) => ({ q: clean(x?.q, 200), a: clean(x?.a, 400) }))
    .filter((x) => x.q && x.a);
  if (!qa.length) throw new KarteError('質問と答えを1つ以上入れてください');
  const [row] = await db.query(
    `INSERT INTO staff_voices (facility_id, initials, age_band, job_type, years, qa)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING id`,
    [Number(input.facilityId), initials, clean(input.ageBand, 20), clean(input.jobType, 50), clean(input.years, 20), JSON.stringify(qa)],
  );
  return row;
}

export async function deleteStaffVoice(db, id) {
  const rows = await db.query('DELETE FROM staff_voices WHERE id = $1 RETURNING id', [Number(id)]);
  return rows.length > 0;
}

/** 頭脳に渡す求人の情報（lib/brain/manuscript.js の manuscriptUserContent の形） */
export async function buildManuscriptInput(db, jobPostingId) {
  const [row] = await db.query(
    `SELECT j.*, f.id AS fid, f.organization_id, f.name AS facility_name, f.service_type, f.prefecture, f.city,
            f.pre_opening, to_char(f.opening_date, 'YYYY-MM') AS opening_month, f.features, f.notes AS facility_notes
       FROM job_postings j JOIN facilities f ON f.id = j.facility_id
      WHERE j.id = $1`,
    [Number(jobPostingId)],
  );
  if (!row) return null;
  const voices = await db.query('SELECT initials, age_band, job_type, years, qa FROM staff_voices WHERE facility_id = $1 ORDER BY id', [row.fid]);
  const titles = await db.query(
    `SELECT DISTINCT ON (m.job_posting_id) m.fields->>'title' AS title
       FROM manuscripts m
       JOIN job_postings j ON j.id = m.job_posting_id
       JOIN facilities f ON f.id = j.facility_id
      WHERE f.organization_id = $1 AND m.job_posting_id <> $2
      ORDER BY m.job_posting_id, m.id DESC`,
    [row.organization_id, row.id],
  );
  const month = row.opening_month ? `${Number(row.opening_month.slice(0, 4))}年${Number(row.opening_month.slice(5, 7))}月` : null;
  return {
    facilityName: row.facility_name,
    serviceType: row.service_type,
    prefecture: row.prefecture,
    city: row.city,
    preOpening: row.pre_opening,
    openingDate: month,
    jobType: row.job_type,
    employmentType: row.employment_type,
    salary: row.salary,
    workHours: row.work_hours,
    holidays: row.holidays,
    duties: row.duties,
    requirements: row.requirements,
    welcomed: row.welcomed,
    benefits: row.benefits,
    training: row.training,
    features: row.features,
    targetPersona: row.target_persona,
    notes: [row.notes, row.facility_notes].filter(Boolean).join('\n') || null,
    staffVoices: voices.map((v) => ({ initials: v.initials, ageBand: v.age_band, jobType: v.job_type, years: v.years, qa: v.qa ?? [] })),
    otherTitles: titles.map((t) => t.title).filter(Boolean),
  };
}
