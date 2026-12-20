// 日付の計算（日本時間）。週は日曜はじまり（日〜土）。日付は 'YYYY-MM-DD' の文字列で扱う（時差でずれないように）。
const DAY_MS = 86_400_000;
const JST_MS = 9 * 3_600_000;

const toUtc = (d) => new Date(`${d}T00:00:00Z`);

/** 日本時間の今日（'YYYY-MM-DD'） */
export const jstToday = (now = new Date()) => new Date(now.getTime() + JST_MS).toISOString().slice(0, 10);

export const addDays = (d, n) => new Date(toUtc(d).getTime() + n * DAY_MS).toISOString().slice(0, 10);

/** 曜日（0＝日曜 … 6＝土曜） */
export const weekday = (d) => toUtc(d).getUTCDay();

/** その日が入る週の日曜日 */
export const weekStartOf = (d) => addDays(d, -weekday(d));

/** 終わった週のうち、いちばん新しい週の日曜日（日曜日なら、前の日に終わった週） */
export const lastCompleteWeek = (now = new Date()) => addDays(weekStartOf(jstToday(now)), -7);

export const isSunday = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d)) && !Number.isNaN(toUtc(d).getTime()) && weekday(d) === 0;

const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** 週の見出し（例：12/13〜12/19） */
export const weekRange = (weekStart) => `${md(weekStart)}〜${md(addDays(weekStart, 6))}`;

/** 期間の見出し（例：11/29〜12/26） */
export const periodRange = (weeks) => (weeks.length ? `${md(weeks[0])}〜${md(addDays(weeks[weeks.length - 1], 6))}` : '');

/**
 * 'YYYY-MM' の月報に入れる週（土曜日がその月に入る週）の日曜日の一覧。
 * 月報は翌月のはじめに送るので、その月の中で終わった週だけを入れる（月末をまたぐ週は次の月に入る）
 */
export function monthWeeks(month) {
  const first = `${month}-01`;
  let saturday = addDays(first, (6 - weekday(first) + 7) % 7);
  const weeks = [];
  while (saturday.slice(0, 7) === month) {
    weeks.push(addDays(saturday, -6));
    saturday = addDays(saturday, 7);
  }
  return weeks;
}

/** 日本時間で、先月（'YYYY-MM'） */
export function prevMonth(now = new Date()) {
  const d = toUtc(`${jstToday(now).slice(0, 7)}-01`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
}

/** 'YYYY-MM' の次の月 */
export function nextMonth(month) {
  const d = toUtc(`${month}-01`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 7);
}

export const monthLabel = (month) => `${Number(month.slice(0, 4))}年${Number(month.slice(5, 7))}月`;

/** 日時（Date か文字列）→ 日本時間の日付 'YYYY-MM-DD' */
export const jstDateOf = (v) => (v ? jstToday(new Date(v)) : null);
