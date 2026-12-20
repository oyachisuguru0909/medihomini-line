// 毎週の数字（求人ごと・媒体ごと）と、効果不良の判定（指示書13章）・時期カレンダー（指示書15章）。
// 数字は、実行システム（VPS）ができるまでは運営がカルテで入れ、できたら実行システムが毎週月曜に入れる。
import { addDays, isSunday, lastCompleteWeek, weekRange } from './weeks.js';

export const MEDIA = { jobmedley: 'ジョブメドレー', airwork: 'Airワーク' };

/** 数字の項目（列の名前と見出し）。取れない項目は空（NULL）のまま */
export const METRICS = [
  { key: 'impressions', label: '表示' },
  { key: 'views', label: '閲覧' },
  { key: 'apply_starts', label: '応募開始' },
  { key: 'applications', label: '応募' },
  { key: 'cost', label: '費用' },
  { key: 'scouts_sent', label: 'スカウト送信' },
  { key: 'scout_replies', label: 'スカウト返信' },
];
const KEYS = METRICS.map((m) => m.key);

export class MetricsError extends Error {}

/**
 * 1つの求人・媒体・週の数字を入れる（同じ週があれば上書き）。
 * @param {{ jobPostingId: number, media?: string, weekStart: string, values: object, source?: 'manual' | 'executor', by?: string | null, now?: Date }} input
 */
export async function saveMetrics(db, { jobPostingId, media = 'jobmedley', weekStart, values = {}, source = 'manual', by = null, now = new Date() }) {
  if (!MEDIA[media]) throw new MetricsError('媒体がわかりません');
  if (!isSunday(weekStart)) throw new MetricsError('週は、はじまりの日曜日の日付で選んでください');
  if (weekStart > lastCompleteWeek(now)) throw new MetricsError('まだ終わっていない週の数字は入れられません');
  const [job] = await db.query(
    `SELECT j.id, o.airwork_option FROM job_postings j
       JOIN facilities f ON f.id = j.facility_id JOIN organizations o ON o.id = f.organization_id
      WHERE j.id = $1`,
    [Number(jobPostingId)],
  );
  if (!job) throw new MetricsError('求人が見つかりません');
  if (media === 'airwork' && !job.airwork_option) throw new MetricsError('Airワークのオプションの契約ではありません');
  const nums = METRICS.map(({ key, label }) => {
    const v = values?.[key];
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(String(v).normalize('NFKC').replace(/,/g, '').trim());
    if (!Number.isInteger(n) || n < 0 || n > 10_000_000) throw new MetricsError(`${label}は0以上の整数で入れてください`);
    return n;
  });
  if (nums.every((n) => n === null)) throw new MetricsError('数字が1つも入っていません');
  const cols = KEYS.join(', ');
  const params = KEYS.map((_, i) => `$${i + 4}`).join(', ');
  const updates = KEYS.map((k) => `${k} = EXCLUDED.${k}`).join(', ');
  const [row] = await db.query(
    `INSERT INTO job_metrics (job_posting_id, media, week_start, ${cols}, source, updated_by)
     VALUES ($1, $2, $3::date, ${params}, $${KEYS.length + 4}, $${KEYS.length + 5})
     ON CONFLICT (job_posting_id, media, week_start)
     DO UPDATE SET ${updates}, source = EXCLUDED.source, updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING job_posting_id, media, week_start::text AS week_start, ${cols}`,
    [job.id, media, weekStart, ...nums, source, by],
  );
  return row;
}

/**
 * 求人の数字を読み込む。→ { [jobId]: { jobmedley: { 'YYYY-MM-DD': row }, airwork: {...} } }
 */
export async function loadMetrics(db, jobIds, fromWeek, toWeek) {
  const ids = [...new Set(jobIds.map(Number))];
  const out = Object.fromEntries(ids.map((id) => [id, { jobmedley: {}, airwork: {} }]));
  if (!ids.length) return out;
  const rows = await db.query(
    `SELECT job_posting_id, media, week_start::text AS week_start, ${KEYS.join(', ')}, source
       FROM job_metrics
      WHERE job_posting_id = ANY($1::int[]) AND week_start BETWEEN $2::date AND $3::date`,
    [ids, fromWeek, toWeek],
  );
  for (const r of rows) out[r.job_posting_id][r.media][r.week_start] = r;
  return out;
}

const isNum = (v) => Number.isInteger(v);

/** 合計（取れた数字だけ。1つも取れていなければ null） */
export function sumOf(rows, key) {
  const vals = rows.map((r) => r?.[key]).filter(isNum);
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
}

/** 前週比などの増減（例：+15%）。比べられないときは null */
export function pct(cur, prev) {
  if (!isNum(cur) || !isNum(prev) || prev === 0) return null;
  const p = Math.round(((cur - prev) / prev) * 100);
  return p > 0 ? `+${p}%` : p < 0 ? `${p}%` : '±0%';
}

const DROP_CHECKS = [
  { key: 'impressions', label: '表示' },
  { key: 'views', label: '閲覧' },
  { key: 'applications', label: '応募' },
];

/**
 * 効果不良の判定（指示書13章）。byWeek は1つの媒体の { 'YYYY-MM-DD': row }。
 * ① 応募が2週続けて0件 ② 表示・閲覧・応募のどれかが、直前4週の平均より3割以上落ちた
 * 直す場所は、数字がどこで落ちているかで決める（表示・閲覧が落ちた → タイトル、閲覧はあるのに応募が少ない → 仕事内容）
 * @returns {{ poor: boolean, reasons: { key: string, text: string }[], field: string | null } | null} その週の数字がなければ null
 */
export function judgeWeek(byWeek, week) {
  const cur = byWeek?.[week];
  if (!cur) return null;
  const prev = byWeek[addDays(week, -7)];
  const reasons = [];
  if (cur.applications === 0 && prev?.applications === 0) reasons.push({ key: 'zero', text: '応募が2週続けて0件です' });
  const past = [1, 2, 3, 4].map((i) => byWeek[addDays(week, -7 * i)]);
  for (const { key, label } of DROP_CHECKS) {
    if (!isNum(cur[key])) continue;
    const vals = past.map((r) => r?.[key]).filter(isNum);
    if (vals.length < 4) continue; // 4週そろうまでは②で判定しない
    const avg = vals.reduce((a, b) => a + b, 0) / 4;
    if (avg > 0 && cur[key] <= avg * 0.7 + 1e-9) {
      if (key === 'applications' && reasons.some((r) => r.key === 'zero')) continue;
      reasons.push({ key, text: `${label}が直前4週の平均（${Math.round(avg * 10) / 10}）より${Math.round((1 - cur[key] / avg) * 100)}%落ちました` });
    }
  }
  const top = reasons.some((r) => r.key === 'impressions' || r.key === 'views');
  const field = reasons.length ? (top ? 'title' : 'duties') : null;
  return { poor: reasons.length > 0, reasons, field };
}

/** 直す場所の見立て（指示書13章） */
export const FUNNEL_HINT = {
  title: '表示・閲覧が落ちている → 一覧で選ばれていない（タイトル、給与の見せ方、写真）',
  duties: '閲覧はあるのに応募が少ない → 中身で不安が残っている（仕事内容、1日の流れ、条件の見せ方）',
};

// 時期カレンダー（指示書15章。たたき台なので、本人の経験で直す）
const SEASONS = [
  [[1, 2, 3], '1〜3月：4月入職を目指して動く人が多い → 「4月入職OK」「入職日は相談可」「新年度からのスタート」'],
  [[4, 5], '4〜5月：新年度のあと、連休明けに転職を考え始める人がいる → 人間関係・職場の雰囲気・定着、ブランク可'],
  [[6, 7], '6〜7月：夏の賞与のあとに動く人がいる → 賞与の実績、入職時期の相談'],
  [[8], '8月：お盆の前後は見られにくい → 写真やタイトルを新しくして、新着を活かす'],
  [[9, 10], '9〜10月：下半期のはじまり → 「10月入職OK」'],
  [[11, 12], '11〜12月：冬の賞与のあと、1月入職を目指す人がいる → 「年明けスタートOK」。年末年始は見られにくいので、年明けに向けた見直しを先に入れる'],
];

/** 月（1〜12）の時期の見立て */
export function seasonNote(month) {
  const m = Number(month);
  return `${m}月。${(SEASONS.find(([ms]) => ms.includes(m)) ?? SEASONS[0])[1]}`;
}

/** 1週分の数字を1行に（取れない数字は書かない） */
export function weekLine(week, row) {
  if (!row) return `${weekRange(week)}：数字なし`;
  const parts = [
    isNum(row.impressions) ? `表示 ${row.impressions}` : null,
    isNum(row.views) ? `閲覧 ${row.views}` : null,
    isNum(row.apply_starts) ? `応募開始 ${row.apply_starts}` : null,
    isNum(row.applications) ? `応募 ${row.applications}` : null,
    isNum(row.scouts_sent) ? `スカウト 送信${row.scouts_sent}${isNum(row.scout_replies) ? `・返信${row.scout_replies}` : ''}` : null,
  ].filter(Boolean);
  return `${weekRange(week)}：${parts.join('・') || '数字なし'}`;
}

/** 頭脳に渡す「数字と見立ての手がかり」（直近の週から古い順に並べる） */
export function metricsContext(byWeek, week, { judgement = null, weeks = 6 } = {}) {
  const lines = [];
  for (let i = weeks - 1; i >= 0; i -= 1) {
    const w = addDays(week, -7 * i);
    if (byWeek?.[w]) lines.push(weekLine(w, byWeek[w]));
  }
  const out = [`ジョブメドレーの週ごとの数字（古い順）\n${lines.length ? lines.join('\n') : 'まだ数字がありません'}`];
  if (judgement?.poor) {
    out.push(`判定：効果不良（${judgement.reasons.map((r) => r.text).join('／')}）`);
    if (judgement.field) out.push(`見立ての手がかり：${FUNNEL_HINT[judgement.field]}`);
  }
  out.push('競合の条件：今回はなし（相場との比較はしない。数字にないことは書かない）');
  return out.join('\n');
}
