// 週次レポート（指示書13章）。毎週月曜（日本時間）から、前週（日〜土）の数字を契約ごとにまとめ、登録者全員にLINEで送る。
// - 掲載中の求人の数字がそろったら送る。そろわないまま水曜になったら、ある分だけで送る（取れない数字は書かない）
// - 1つの契約に1週1回だけ（weekly_reports の行を先に入れた実行だけが送る）
// - 効果不良の求人は、頭脳に改善案をつくらせ（バッチ）、できたら登録者全員に送る（lib/revisions.js の finishRevision）。
//   ただし、前の案に返事がない求人・直して2週間たっていない求人・今月のAIの使用額が上限に届いた契約・
//   今月の見直しの回数を使い切った契約（選んでも反映できない）には、つくらない
// - 数字が入っていない契約があれば、月曜に1回だけ運営に知らせる（実行システムができるまでは、運営がカルテで入れる）
import { addDays, jstDateOf, jstToday, lastCompleteWeek, weekRange, weekStartOf, weekday } from './weeks.js';
import { pendingStrategyLabels, STRATEGY_TEXTS } from './strategy.js';
import { MEDIA, judgeWeek, loadMetrics, metricsContext, pct, sumOf } from './metrics.js';
import { jobLabel, memberUserIds, revisionsLeft, startSystemRevision, submitRevision, systemProposalBlock } from './revisions.js';
import { systemBudgetOk } from './usage.js';
import { FIELDS } from './brain/manuscript.js';
import { karteUrl } from './karte.js';

const text = (t) => ({ type: 'text', text: t });
const fieldLabel = (key) => FIELDS.find((f) => f.key === key)?.label ?? key;
const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const isNum = (v) => Number.isInteger(v);
const HISTORY_WEEKS = 6;
const KEYS = ['impressions', 'views', 'apply_starts', 'applications', 'scouts_sent', 'scout_replies'];

/** 掲載中の求人（週次レポートの対象） */
export async function activeJobs(db, organizationId) {
  return db.query(
    `SELECT j.id, j.job_type, j.employment_type, j.refreshed_at, f.name AS facility_name,
            (SELECT m.id FROM manuscripts m WHERE m.job_posting_id = j.id ORDER BY m.id DESC LIMIT 1) AS manuscript_id
       FROM job_postings j JOIN facilities f ON f.id = j.facility_id
      WHERE f.organization_id = $1 AND j.status = 'active'
      ORDER BY f.id, j.id`,
    [organizationId],
  );
}

const agg = (rows) => Object.fromEntries(KEYS.map((k) => [k, sumOf(rows, k)]));
const pctLine = (label, c, p) => (isNum(c) ? `${label} ${c}${pct(c, p) ? `（前週比 ${pct(c, p)}）` : ''}` : null);
const absLine = (label, c, p) => (isNum(c) ? `${label} ${c}${isNum(p) ? `（前週 ${p}）` : ''}` : null);
const scoutLine = (s, r) => (isNum(s) ? `スカウト 送信${s}${isNum(r) ? `・返信${r}` : ''}` : null);

function mediaLines(media, cur, prev) {
  const p = prev ?? {};
  if (media === 'jobmedley') {
    return [pctLine('閲覧', cur.views, p.views), absLine('応募', cur.applications, p.applications), scoutLine(cur.scouts_sent, cur.scout_replies)].filter(Boolean);
  }
  return [pctLine('表示', cur.impressions, p.impressions), pctLine('閲覧', cur.views, p.views), absLine('応募', cur.applications, p.applications)].filter(Boolean);
}

/**
 * 週次レポートの文（指示書13章の形）。
 * @param {{ week: string, jobs: object[], metrics: object, airwork?: boolean, poor?: object[], notes?: string[], missing?: object[] }} d
 */
export function weeklyReportText({ week, jobs, metrics, airwork = false, poor = [], notes = [], missing = [] }) {
  const prevWeek = addDays(week, -7);
  const out = [`【週次レポート】${weekRange(week)}`];
  for (const media of airwork ? ['jobmedley', 'airwork'] : ['jobmedley']) {
    const withData = jobs.filter((j) => metrics[j.id]?.[media]?.[week]);
    if (!withData.length) continue;
    const cur = agg(withData.map((j) => metrics[j.id][media][week]));
    const prevRows = withData.map((j) => metrics[j.id][media][prevWeek]);
    const prev = prevRows.every(Boolean) ? agg(prevRows) : null; // 前週がない求人があれば、合計は比べない
    const lines = mediaLines(media, cur, prev);
    if (!lines.length) continue;
    out.push('', MEDIA[media], ...lines);
    if (withData.length >= 2) {
      out.push('', '求人ごと');
      for (const j of withData) {
        const per = mediaLines(media, metrics[j.id][media][week], metrics[j.id][media][prevWeek]);
        out.push(`・${jobLabel(j)}`, `　${per.join('・')}`);
      }
    }
  }
  if (missing.length) out.push('', `※次の求人は、数字を取れませんでした：${missing.map(jobLabel).join('、')}`);
  out.push('');
  if (!poor.length) {
    out.push('判定：順調です（効果不良の求人はありません）。');
  } else {
    out.push(`判定：効果不良の求人が${poor.length}件あります。`);
    for (const p of poor) {
      const fix = p.created
        ? `「${fieldLabel(p.judgement.field)}」の改善案をつくって、このトークでお送りします。`
        : p.block === 'unanswered'
          ? '前にお送りした改善案から選べます。'
          : p.block === 'recent'
            ? '直してから2週間は、効果を見ています。'
            : p.block === 'limit'
              ? '今月の見直しの回数を使い切っているため、改善案は来月お送りします。'
              : '';
      out.push(`・${jobLabel(p.job)}：${p.judgement.reasons.map((r) => r.text).join('。')}。${fix}`);
    }
  }
  for (const n of notes) out.push(`・${n}`);
  return out.join('\n');
}

/** 判定に書き添えること：新着表示をした週・修正した求人の翌週と翌々週の差（指示書13章） */
async function weeklyNotes(db, organizationId, jobs, metrics, week) {
  const notes = [];
  const end = addDays(week, 6);
  for (const j of jobs) {
    const d = jstDateOf(j.refreshed_at);
    if (!d || d < week || d > end) continue;
    const cur = metrics[j.id]?.jobmedley?.[week]?.views;
    const prev = metrics[j.id]?.jobmedley?.[addDays(week, -7)]?.views;
    notes.push(isNum(cur) && isNum(prev) && cur > prev ? `新着表示の週のため、閲覧が増えています（${jobLabel(j)}）。` : `新着表示をした週です（${jobLabel(j)}）。`);
  }
  const revs = await db.query(
    `SELECT DISTINCT ON (job_posting_id) job_posting_id, field_key, (applied_at AT TIME ZONE 'Asia/Tokyo')::date::text AS date
       FROM revision_requests
      WHERE organization_id = $1 AND status = 'applied' AND field_key <> 'scout'
        AND (applied_at AT TIME ZONE 'Asia/Tokyo')::date BETWEEN $2::date AND $3::date
      ORDER BY job_posting_id, applied_at DESC`,
    [organizationId, addDays(week, -14), addDays(week, -1)],
  );
  for (const r of revs) {
    const j = jobs.find((x) => x.id === r.job_posting_id);
    if (!j) continue;
    const cur = metrics[j.id]?.jobmedley?.[week];
    const before = metrics[j.id]?.jobmedley?.[addDays(weekStartOf(r.date), -7)];
    if (!cur || !before) continue;
    const parts = [];
    const p = pct(cur.views, before.views);
    if (p) parts.push(`閲覧 ${p}`);
    if (isNum(cur.applications) && isNum(before.applications)) parts.push(`応募 ${cur.applications}件（修正前 ${before.applications}件）`);
    if (!parts.length) continue;
    notes.push(`${jobLabel(j)}は${md(r.date)}に「${fieldLabel(r.field_key)}」を修正しました。修正前の週と比べて、${parts.join('・')}。ジョブメドレーは修正すると新着にもなるため、その影響も含みます。`);
  }
  return notes;
}

/** 数字の入力のお願い（月曜に1回だけ。同時に動いても二重に送らない） */
async function remindMissing(db, { week, waiting, env, push, log }) {
  const [claimed] = await db.query(
    "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key",
    [`weekly_reminder:${week}`, JSON.stringify({ at: new Date().toISOString() })],
  );
  if (!claimed) return false;
  const url = karteUrl(env);
  const lines = waiting.map(({ org, missing }) => `・${org.name}（契約#${org.id}）：${missing.map(jobLabel).join('、')}`);
  const msg = text(
    `【数字の入力のお願い】${weekRange(week)}\n週次レポートの数字がまだの求人があります。カルテの各求人の「数字」から入れてください。そろうと週次レポートが自動で送られます（水曜からは、ある分だけで送ります）。\n${lines.join('\n')}${url ? `\nカルテ：${url}` : ''}`,
  );
  const admins = (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);
  await Promise.all(admins.map((id) => push(id, [msg]).catch(log)));
  return true;
}

/**
 * 週次レポートを送る（定期実行・カルテの［数字を保存］・カルテの［週次レポートを送る］から呼ぶ）。
 * @param {{ now?: Date, env?: object, push?: Function | null, log?: Function, fetchImpl?: Function, sleep?: Function,
 *   organizationId?: number | null, force?: boolean, onlyWhenComplete?: boolean }} opts
 *   force：曜日と数字のそろい方に関係なく送る（送り直しも）。onlyWhenComplete：数字が全部そろったときだけ送る
 */
export async function runWeeklyReports(db, { now = new Date(), env = {}, push = null, log = console.error, fetchImpl = fetch, sleep, organizationId = null, force = false, onlyWhenComplete = false } = {}) {
  const week = lastCompleteWeek(now);
  const dow = weekday(jstToday(now));
  if (!push || (!force && dow === 0)) return { week, sent: 0, waiting: 0 }; // 日曜は送らない（月曜から）
  const orgs = await db.query(
    `SELECT o.id, o.name, o.airwork_option FROM organizations o
      WHERE o.status = 'active' AND ($1::int IS NULL OR o.id = $1)
        AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM weekly_reports w WHERE w.organization_id = o.id AND w.week_start = $2::date))
      ORDER BY o.id`,
    [organizationId, week, force],
  );
  let sent = 0;
  const waiting = [];
  for (const org of orgs) {
    try {
      const jobs = await activeJobs(db, org.id);
      if (!jobs.length) continue;
      const metrics = await loadMetrics(db, jobs.map((j) => j.id), addDays(week, -7 * HISTORY_WEEKS), week);
      const have = jobs.filter((j) => metrics[j.id].jobmedley[week]);
      const missing = jobs.filter((j) => !metrics[j.id].jobmedley[week]);
      if (!have.length || (missing.length && !force && (onlyWhenComplete || dow < 3))) {
        if (missing.length) waiting.push({ org, missing });
        continue;
      }
      const claimed = await db.query(
        force
          ? `INSERT INTO weekly_reports (organization_id, week_start) VALUES ($1, $2::date)
             ON CONFLICT (organization_id, week_start) DO UPDATE SET status = 'sending', body = NULL, error = NULL, created_at = now(), sent_at = NULL
             RETURNING organization_id`
          : `INSERT INTO weekly_reports (organization_id, week_start) VALUES ($1, $2::date)
             ON CONFLICT (organization_id, week_start) DO NOTHING RETURNING organization_id`,
        [org.id, week],
      );
      if (!claimed.length) continue; // ほかの実行が先に送った
      const poor = [];
      let budgetOk = null; // 今月のAIの使用額が上限より下か（必要になったときに1回だけ調べる）
      let left = null; // 今月の見直しの残りの回数（同じ）
      for (const j of have) {
        const judgement = judgeWeek(metrics[j.id].jobmedley, week);
        if (!judgement?.poor) continue;
        let created = false;
        let block = env.ANTHROPIC_API_KEY && j.manuscript_id && judgement.field ? await systemProposalBlock(db, j.id) : 'none';
        if (!block) {
          left ??= await revisionsLeft(db, org.id, env);
          if (!left) block = 'limit';
        }
        if (!block) {
          budgetOk ??= await systemBudgetOk(db, org.id, { env, now });
          if (!budgetOk) block = 'budget';
        }
        if (!block) {
          const r = await startSystemRevision(db, {
            organizationId: org.id,
            jobPostingId: j.id,
            fieldKey: judgement.field,
            origin: 'weekly',
            context: metricsContext(metrics[j.id].jobmedley, week, { judgement }),
          });
          if (r.revision) {
            try {
              await submitRevision(db, r.revision.id, { env, fetchImpl, sleep });
              created = true;
            } catch (err) {
              log(err);
            }
          }
        }
        poor.push({ job: j, judgement, created, block });
      }
      const notes = await weeklyNotes(db, org.id, jobs, metrics, week);
      // 毎月のスカウトの作戦が返事待ちなら、ひとこと添える（選ばれるまでは使わないため）
      const pendingStrategies = await pendingStrategyLabels(db, org.id).catch(() => []);
      if (pendingStrategies.length) notes.push(STRATEGY_TEXTS.pending(pendingStrategies));
      const body = weeklyReportText({ week, jobs: have, metrics, airwork: org.airwork_option, poor, notes, missing });
      const to = await memberUserIds(db, org.id);
      let delivered = 0;
      for (const u of to) {
        try {
          await push(u, [text(body)]);
          delivered += 1;
        } catch (err) {
          log(err);
        }
      }
      const status = to.length && !delivered ? 'failed' : 'sent';
      await db.query(
        `UPDATE weekly_reports SET status = $3, body = $4, poor_job_ids = $5::jsonb, error = $6, sent_at = now()
          WHERE organization_id = $1 AND week_start = $2::date`,
        [org.id, week, status, body, JSON.stringify(poor.map((p) => p.job.id)), to.length ? (delivered ? null : 'LINEで送れませんでした') : '送り先の登録者がいません'],
      );
      if (status === 'sent') sent += 1;
    } catch (err) {
      log(err);
    }
  }
  if (!force && !organizationId && dow === 1 && waiting.length) await remindMissing(db, { week, waiting, env, push, log });
  return { week, sent, waiting: waiting.length };
}
