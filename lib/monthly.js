// 毎月の配信（指示書13章・14章）。毎月はじめに、契約ごとに次の3つを1回の配信にまとめて送る（LINEの通数を増やさない）。
// ① 月報（先月の数字と、総括・課題3つ・目標3つ。会員ページで見る）② 掲載中の求人ごとの見直し案 ③ 今月のスカウトの作戦（lib/strategy.js）④ 新着表示の案内
// - 月報の期間は、先月の中で終わった週（土曜日が先月に入る週）。最後の週の数字がそろったら作り始め、そろわなくても3日には作る
// - 総括・課題・目標と見直し案は頭脳（Opusの最大品質・バッチ）がつくり、全部そろったら送る（26時間たったら、できた分だけで送る）
// - 新着表示は［新着にする］が押された月だけ行う。実行システム（VPS）ができるまでは、運営が管理画面で1文字変えて［新着にしました］を押す
import { addDays, jstToday, monthLabel, monthWeeks, nextMonth, periodRange, prevMonth, weekRange } from './weeks.js';
import { judgeWeek, loadMetrics, metricsContext, pct, seasonNote, sumOf, weekLine } from './metrics.js';
import { jobLabel, memberUserIds, monthlyLimitOf, optionPreview, revisionsLeft, startSystemRevision, submitRevision, systemProposalBlock } from './revisions.js';
import { systemBudgetOk } from './usage.js';
import { FIELDS } from './brain/manuscript.js';
import { createBatch, messageParams, messageResult } from './brain/claude.js';
import { creativeFallbackEffort, taskConfig } from './brain/models.js';
import { resultError } from './brain/jobs.js';
import { markShown, startStrategies, strategiesForRun, strategyMessage } from './strategy.js';

export const REVIEW_MIN_AGE_DAYS = 14; // 原稿をつくってから2週間たっていない求人には、見直し案を出さない
export const PREPARE_TIMEOUT_HOURS = 26; // バッチの期限（24時間）を過ぎても終わらなければ、できた分だけで送る
const KEYS = ['impressions', 'views', 'apply_starts', 'applications', 'scouts_sent', 'scout_replies'];

const text = (t) => ({ type: 'text', text: t });
const fieldLabel = (key) => FIELDS.find((f) => f.key === key)?.label ?? key;
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const pb = (label, data, displayText = label) => ({ type: 'postback', label, data, displayText });
const adminIds = (env) => (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);
const isNum = (v) => Number.isInteger(v);

export const MONTHLY_TEXTS = {
  reviewsIntro: (n) =>
    `【今月の見直し案】\n時期と数字をふまえて、掲載中の求人ごとに見直し案をつくりました。使いたい案の［この案にする］を押すと、反映の確認に進みます（反映すると、今月の見直しの回数を1回使います。毎月${n}回まで）。`,
  noSummary: '総括・課題・目標は準備中です。',
};

export const REFRESH_TEXTS = {
  accepted: '受け付けました。終わったらお知らせします。',
  skipped: '承知しました。来月またご案内します。',
  alreadyOk: '今月の新着表示は、すでに受け付けています。',
  alreadySkip: '今月の新着表示は「今月はしない」で承っています。',
  expired: 'この案内は使えなくなりました。来月の案内をお待ちください。',
  nothing: '今月は、見直しの反映などで新着になる求人ばかりのため、新着表示は行いません。',
  paused: 'お支払いが確認できないため、新着表示を止めています。［契約・担当者］→［カードの変更］から手続きしてください。',
  done: (n) => `新着にしました（ジョブメドレー${n}件）。`,
  adminDone: (id) => `新着にした記録を残し、会員にお知らせしました（契約#${id}）。`,
  adminAlready: 'この新着表示は、すでに記録済みか、受け付け前です。',
};

/** 契約の求人（下書きは除く）と最新の原稿 */
async function orgJobs(db, organizationId) {
  return db.query(
    `SELECT j.id, j.job_type, j.employment_type, j.status, f.name AS facility_name, m.id AS manuscript_id, m.created_at AS manuscript_at
       FROM job_postings j
       JOIN facilities f ON f.id = j.facility_id
       LEFT JOIN LATERAL (SELECT id, created_at FROM manuscripts WHERE job_posting_id = j.id ORDER BY id DESC LIMIT 1) m ON true
      WHERE f.organization_id = $1 AND j.status <> 'draft'
      ORDER BY f.id, j.id`,
    [organizationId],
  );
}

const pickRow = (r) => Object.fromEntries(KEYS.map((k) => [k, r?.[k] ?? null]));
const totalOf = (rows) => Object.fromEntries(KEYS.map((k) => [k, sumOf(rows, k)]));

/**
 * 月報の数字をまとめる（ジョブメドレー）。前期は、今期の直前の同じ週数。
 * @returns {Promise<{ report: object, metrics: object, jobs: object[] }>}
 */
export async function buildMonthlyReport(db, org, month) {
  const weeks = monthWeeks(month);
  const prevWeeks = weeks.map((_, i) => addDays(weeks[0], -7 * (weeks.length - i)));
  const jobs = await orgJobs(db, org.id);
  const metrics = await loadMetrics(db, jobs.map((j) => j.id), prevWeeks[0], weeks[weeks.length - 1]);
  const jobReports = jobs
    .map((j) => {
      const cur = weeks.map((w) => metrics[j.id].jobmedley[w] ?? null);
      const prev = prevWeeks.map((w) => metrics[j.id].jobmedley[w] ?? null);
      return {
        id: j.id,
        label: jobLabel(j),
        status: j.status,
        weeks: weeks.map((w, i) => ({ week: w, has: Boolean(cur[i]), ...pickRow(cur[i]) })),
        totals: totalOf(cur.filter(Boolean)),
        prevTotals: prev.some(Boolean) ? totalOf(prev.filter(Boolean)) : null,
        hasData: cur.some(Boolean),
      };
    })
    .filter((j) => j.hasData || j.status === 'active');
  const withData = jobReports.filter((j) => j.hasData);
  const from = weeks[0];
  const to = addDays(weeks[weeks.length - 1], 6);
  const revised = await db.query(
    `SELECT r.job_posting_id, r.field_key, (r.applied_at AT TIME ZONE 'Asia/Tokyo')::date::text AS date
       FROM revision_requests r
      WHERE r.organization_id = $1 AND r.status = 'applied' AND r.field_key <> 'scout'
        AND (r.applied_at AT TIME ZONE 'Asia/Tokyo')::date BETWEEN $2::date AND $3::date
      ORDER BY r.applied_at`,
    [org.id, from, to],
  );
  const refreshed = await db.query(
    `SELECT (refresh_done_at AT TIME ZONE 'Asia/Tokyo')::date::text AS date, refresh_done_job_ids
       FROM monthly_runs
      WHERE organization_id = $1 AND refresh_done_at IS NOT NULL
        AND jsonb_array_length(COALESCE(refresh_done_job_ids, '[]'::jsonb)) > 0
        AND (refresh_done_at AT TIME ZONE 'Asia/Tokyo')::date BETWEEN $2::date AND $3::date`,
    [org.id, from, to],
  );
  const labelOf = (id) => jobReports.find((j) => j.id === id)?.label ?? `求人#${id}`;
  const events = [
    ...revised.map((r) => ({ date: r.date, text: `${labelOf(r.job_posting_id)}の「${fieldLabel(r.field_key)}」を修正` })),
    ...refreshed.map((r) => ({ date: r.date, text: `新着表示（${(r.refresh_done_job_ids ?? []).length}件）` })),
  ].sort((a, b) => a.date.localeCompare(b.date));
  const report = {
    month,
    label: monthLabel(month),
    orgName: org.name,
    weeks,
    prevWeeks,
    range: periodRange(weeks),
    prevRange: periodRange(prevWeeks),
    jobs: jobReports,
    totals: totalOf(withData.flatMap((j) => j.weeks.filter((w) => w.has))),
    prevTotals: withData.some((j) => j.prevTotals) ? totalOf(withData.map((j) => j.prevTotals).filter(Boolean)) : null,
    events,
    hasData: withData.length > 0,
  };
  return { report, metrics, jobs };
}

// ───── 月報の総括・課題・目標（頭脳） ─────

const INSIGHTS_SYSTEM = `あなたは、医療・障害福祉に特化した採用代行会社OMINASの採用コンサルタントです。
「メディホー mini」（障害福祉事業所向けの月額の採用支援。LINEで原稿の見直し・スカウト・新着表示・レポートを行う）の会員に送る、月報の「総括」「課題3つ」「目標3つ」を書きます。

【書き方の決まり】
- 総括は3〜4文。期間全体の応募数と前期比、良かった点、最大の課題を書く。
- 課題3つと目標3つ。期間の合計と週ごとの推移を見て書く（尻すぼみの求人・伸びている求人、閲覧は多いのに応募が0の求人、スカウトの返信率など）。
- 目標は、来月の数値目標と具体的な打ち手をセットで書く。打ち手は、メディホー miniでできること（LINEの［ジョブメドレー管理］からの原稿の見直し、毎月の新着表示、スカウトの作戦と送る相手の見直し）か、事業所が決めること（給与・休日などの条件。決めるのは事業所で、こちらは提案だけ）にする。
- 来月の時期の要素（入職の時期・賞与・連休など）を、目標の打ち手に生かす。
- 事業所名・職種はデータどおりに書く。数字を必ず入れる。データにない数字や事実は書かない。
- データが少ない（1〜2週）ときや前期の数字がないときは、そのことを総括に書き、無理に傾向や前期比を言わない。
- 競合の事業所名は出さない。「AI」という言葉は使わない。会員がそのまま読む文なので、です・ます調で、専門用語を避けて書く。

【出力形式】（この形だけを出力する）
【総括】
（3〜4文）

【課題1】（見出し。20字以内）
（本文。2〜3文）

【課題2】（見出し）
（本文）

【課題3】（見出し）
（本文）

【目標1】（見出し。20字以内）
（本文。2〜3文。数値目標と打ち手）

【目標2】（見出し）
（本文）

【目標3】（見出し）
（本文）`;

const totalsLine = (t, p) => {
  if (!t) return '数字なし';
  const parts = [
    isNum(t.views) ? `閲覧 ${t.views}${p && isNum(p.views) ? `（前期 ${p.views}${pct(t.views, p.views) ? `・${pct(t.views, p.views)}` : ''}）` : ''}` : null,
    isNum(t.applications) ? `応募 ${t.applications}${p && isNum(p.applications) ? `（前期 ${p.applications}）` : ''}` : null,
    isNum(t.scouts_sent) ? `スカウト 送信${t.scouts_sent}${isNum(t.scout_replies) ? `・返信${t.scout_replies}${t.scouts_sent ? `（返信率 ${Math.round((t.scout_replies / t.scouts_sent) * 1000) / 10}%）` : ''}` : ''}` : null,
  ].filter(Boolean);
  return parts.join('／') || '数字なし';
};

/** 頭脳に渡す月報の数字（文） */
export function reportPromptText(report) {
  const lines = [
    `【契約】${report.orgName}`,
    `【月報の期間】${report.label}（${report.range}・${report.weeks.length}週）　前期：${report.prevRange}（${report.prevWeeks.length}週）`,
    `【合計（ジョブメドレー）】${totalsLine(report.totals, report.prevTotals)}`,
    '【求人ごとの数字】',
  ];
  for (const j of report.jobs) {
    lines.push(`■ ${j.label}（${j.status === 'active' ? '掲載中' : '停止中'}）`);
    for (const w of j.weeks) lines.push(`  ${w.has ? weekLine(w.week, w) : `${weekRange(w.week)}：数字なし`}`);
    lines.push(`  今期の合計：${j.hasData ? totalsLine(j.totals, j.prevTotals) : '数字なし'}`);
    if (!j.prevTotals) lines.push('  前期：数字なし');
  }
  lines.push(`【この期間にしたこと】${report.events.length ? `\n${report.events.map((e) => `・${e.date.slice(5).replace('-', '/')} ${e.text}`).join('\n')}` : 'なし'}`);
  lines.push(`【来月の時期】${seasonNote(Number(nextMonth(report.month).slice(5, 7)))}`);
  return lines.join('\n');
}

export function insightsParams(report, { env = {}, effort } = {}) {
  const cfg = taskConfig('creative', env);
  return messageParams({
    model: cfg.model,
    effort: effort || cfg.effort,
    maxTokens: cfg.maxTokens,
    system: INSIGHTS_SYSTEM,
    messages: [{ role: 'user', content: `次の数字から、月報の総括・課題3つ・目標3つを書いてください。\n\n${reportPromptText(report)}` }],
  });
}

const FW = ['', '１', '２', '３'];

/** 頭脳の答えから { summary, issues[3], goals[3] } を取り出す。形が違えば Error */
export function parseInsights(raw) {
  const s = String(raw);
  const block = (label) =>
    s.match(new RegExp(`【${label}】[ \\t]*([^\\n]*)\\n?([\\s\\S]*?)(?=\\n【(?:総括|課題[1-3１-３]|目標[1-3１-３])】|\\s*$)`));
  const summary = block('総括');
  const item = (kind, n) => {
    const m = block(`${kind}[${n}${FW[n]}]`);
    if (!m) return null;
    let title = m[1].trim();
    let body = m[2].trim();
    if (!title) {
      const [first, ...rest] = body.split('\n');
      title = (first ?? '').trim();
      body = rest.join('\n').trim();
    }
    title = title.replace(/^[（(]\s*/, '').replace(/\s*[）)]$/, '');
    return title && body ? { title: title.slice(0, 60), body: body.slice(0, 800) } : null;
  };
  const issues = [1, 2, 3].map((n) => item('課題', n));
  const goals = [1, 2, 3].map((n) => item('目標', n));
  const summaryText = [summary?.[1], summary?.[2]].filter(Boolean).join('\n').trim();
  if (!summaryText || issues.some((x) => !x) || goals.some((x) => !x)) throw new Error('月報の形になっていませんでした');
  return { summary: summaryText.slice(0, 1200), issues, goals };
}

async function createInsightsBatch(run, { env, fetchImpl, sleep, effort }) {
  return createBatch({ apiKey: env.ANTHROPIC_API_KEY, requests: [{ customId: `mon-${run.id}`, params: insightsParams(run.report, { env, effort }) }], fetchImpl, sleep });
}

const setInsightsError = (db, id, message) =>
  db.query('UPDATE monthly_runs SET insights_error = $2 WHERE id = $1 AND insights IS NULL AND insights_error IS NULL', [id, String(message).slice(0, 1000)]);

/** バッチの結果（総括・課題・目標）を受け取る。最大品質で切れたら、1段下げて1回だけつくり直す */
export async function finishMonthlyInsights(db, run, result, { env = {}, log = console.error, fetchImpl = fetch, sleep } = {}) {
  try {
    const r = result?.result;
    if (r?.type !== 'succeeded') throw new Error(resultError(r));
    let res;
    try {
      res = messageResult(r.message);
    } catch (err) {
      const fallback = creativeFallbackEffort(env);
      if (err?.type === 'truncated' && fallback && !run.effort) {
        try {
          const batch = await createInsightsBatch(run, { env, fetchImpl, sleep, effort: fallback });
          const rows = await db.query(
            'UPDATE monthly_runs SET batch_id = $2, effort = $3, checked_at = NULL WHERE id = $1 AND insights IS NULL AND insights_error IS NULL RETURNING id',
            [run.id, batch.id, fallback],
          );
          if (rows.length) return 'resubmitted';
        } catch (e) {
          log(e);
        }
      }
      throw err;
    }
    const insights = parseInsights(res.text);
    await db.query('UPDATE monthly_runs SET insights = $2::jsonb, usage = $3::jsonb WHERE id = $1 AND insights IS NULL', [run.id, JSON.stringify(insights), JSON.stringify(res.usage ?? {})]);
    return 'done';
  } catch (err) {
    log(err);
    await setInsightsError(db, run.id, err?.message ?? err);
    return 'failed';
  }
}

// ───── 毎月の配信をつくる ─────

/**
 * 先月の月報・見直し案づくりを始める（定期実行・カルテの［月次の配信をつくる］から呼ぶ）。
 * @param {{ now?: Date, env?: object, log?: Function, fetchImpl?: Function, sleep?: Function, organizationId?: number | null, force?: boolean }} opts
 *   force：数字のそろい方に関係なく、つくり直す（テストと例外用）
 */
export async function runMonthly(db, { now = new Date(), env = {}, log = console.error, fetchImpl = fetch, sleep, organizationId = null, force = false } = {}) {
  const month = prevMonth(now);
  const day = Number(jstToday(now).slice(8, 10));
  const monthDate = `${month}-01`;
  // 先月のうちに会員だった契約だけ（今月はじめた契約は、来月から）
  const thisMonthStart = `${jstToday(now).slice(0, 7)}-01T00:00:00+09:00`;
  const orgs = await db.query(
    `SELECT o.id, o.name FROM organizations o
      WHERE o.status = 'active' AND ($1::int IS NULL OR o.id = $1)
        AND EXISTS (SELECT 1 FROM job_postings j JOIN facilities f ON f.id = j.facility_id WHERE f.organization_id = o.id AND j.status = 'active')
        AND ($3::boolean OR (o.created_at < $4::timestamptz
             AND NOT EXISTS (SELECT 1 FROM monthly_runs r WHERE r.organization_id = o.id AND r.month = $2::date)))
      ORDER BY o.id`,
    [organizationId, monthDate, force, thisMonthStart],
  );
  const started = [];
  for (const org of orgs) {
    try {
      const { report, metrics, jobs } = await buildMonthlyReport(db, org, month);
      const lastWeek = report.weeks[report.weeks.length - 1];
      const active = report.jobs.filter((j) => j.status === 'active');
      const ready = active.length > 0 && active.every((j) => j.weeks.find((w) => w.week === lastWeek)?.has);
      if (!force && !ready && day < 3) continue; // 最後の週の数字を、3日まで待つ
      if (force) await db.query('DELETE FROM monthly_runs WHERE organization_id = $1 AND month = $2::date', [org.id, monthDate]);
      const [run] = await db.query(
        `INSERT INTO monthly_runs (organization_id, month, report) VALUES ($1, $2::date, $3::jsonb)
         ON CONFLICT (organization_id, month) DO NOTHING RETURNING *`,
        [org.id, monthDate, JSON.stringify(report)],
      );
      if (!run) continue;
      // ① 月報の総括・課題・目標
      if (!report.hasData) await setInsightsError(db, run.id, '数字がありません');
      else if (!env.ANTHROPIC_API_KEY) await setInsightsError(db, run.id, '頭脳のキーがありません');
      else {
        try {
          const batch = await createInsightsBatch(run, { env, fetchImpl, sleep });
          await db.query('UPDATE monthly_runs SET batch_id = $2 WHERE id = $1', [run.id, batch.id]);
        } catch (err) {
          log(err);
          await setInsightsError(db, run.id, err?.message ?? err);
        }
      }
      // ② 見直し案（掲載中で、原稿をつくってから2週間たった求人ごとに1つ）。前の案に返事がない求人・直して2週間たっていない求人と、
      //    今月のAIの使用額が上限に届いた契約・今月の見直しの回数を使い切った契約には、つくらない
      if (env.ANTHROPIC_API_KEY && (await revisionsLeft(db, org.id, env)) > 0 && (await systemBudgetOk(db, org.id, { env, now }))) {
        const minAge = now.getTime() - REVIEW_MIN_AGE_DAYS * 86_400_000;
        for (const j of jobs.filter((x) => x.status === 'active' && x.manuscript_id && new Date(x.manuscript_at).getTime() <= minAge)) {
          if (await systemProposalBlock(db, j.id)) continue;
          const byWeek = metrics[j.id].jobmedley;
          const judgement = judgeWeek(byWeek, lastWeek);
          const field = judgement?.field ?? 'title';
          const context = `${metricsContext(byWeek, lastWeek, { judgement })}\n今回は毎月の見直し（効果不良でなくても、時期に合わせて1つ見直す）`;
          const r = await startSystemRevision(db, { organizationId: org.id, jobPostingId: j.id, fieldKey: field, origin: 'monthly', context, monthlyRunId: run.id });
          if (!r.revision) continue;
          try {
            await submitRevision(db, r.revision.id, { env, fetchImpl, sleep });
          } catch (err) {
            log(err);
          }
        }
      }
      // ③ 今月のスカウトの作戦（掲載中で、原稿とカルテのスカウトの欄がある求人ごと。見直しの回数・上限金額とは別）
      await startStrategies(db, { run, metrics, lastWeek, now, env, fetchImpl, sleep, log }).catch(log);
      started.push(run.id);
    } catch (err) {
      log(err);
    }
  }
  return { month, started: started.length };
}

// ───── まとめて送る ─────

const liffReportUrl = (env, runId) => (env.LIFF_MYPAGE_ID ? `https://liff.line.me/${env.LIFF_MYPAGE_ID}?report=${runId}` : null);

function reportMessage(run, env) {
  const r = run.report;
  const t = r.totals ?? {};
  const p = r.prevTotals;
  const lines = [
    isNum(t.applications) ? `応募 ${t.applications}件${p && isNum(p.applications) ? `（前期 ${p.applications}件）` : ''}` : null,
    isNum(t.views) ? `閲覧 ${t.views}${p && pct(t.views, p.views) ? `（前期比 ${pct(t.views, p.views)}）` : ''}` : null,
    isNum(t.scouts_sent) ? `スカウト 送信${t.scouts_sent}${isNum(t.scout_replies) ? `・返信${t.scout_replies}` : ''}` : null,
  ].filter(Boolean);
  const url = liffReportUrl(env, run.id);
  const summary = run.insights?.summary ?? MONTHLY_TEXTS.noSummary;
  return {
    type: 'flex',
    altText: `【${r.label}の月報】${lines[0] ?? ''}`,
    contents: {
      type: 'bubble',
      header: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: `【${r.label}の月報】`, weight: 'bold', color: '#06C755' }] },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: `${r.range}（${r.weeks.length}週）`, size: 'xs', color: '#57606a' },
          ...lines.map((l, i) => ({ type: 'text', text: l, size: i === 0 ? 'md' : 'sm', weight: i === 0 ? 'bold' : 'regular', wrap: true })),
          { type: 'separator', margin: 'md' },
          { type: 'text', text: short(summary, 400), size: 'sm', wrap: true, margin: 'md' },
        ],
      },
      ...(url ? { footer: { type: 'box', layout: 'vertical', contents: [{ type: 'button', style: 'primary', color: '#06C755', action: { type: 'uri', label: '月報を見る', uri: url } }] } } : {}),
    },
  };
}

function reviewsMessage(reviews) {
  const bubble = (rev) => ({
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      contents: [
        { type: 'text', text: `見直し案｜${fieldLabel(rev.field_key)}`, weight: 'bold', color: '#06C755', size: 'sm' },
        { type: 'text', text: jobLabel(rev), weight: 'bold', wrap: true, size: 'sm' },
      ],
    },
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: [
        ...(rev.insight ? [{ type: 'text', text: short(rev.insight, 300), size: 'xs', color: '#57606a', wrap: true }, { type: 'separator', margin: 'md' }] : []),
        { type: 'text', text: '案1', weight: 'bold', size: 'sm', margin: 'md' },
        { type: 'text', text: short(optionPreview(rev.field_key, rev.options[0]), 500), size: 'sm', wrap: true },
      ],
    },
    footer: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: [
        { type: 'button', style: 'primary', color: '#06C755', action: pb('この案にする', `m=pick&r=${rev.id}&i=0`, '案1にする') },
        ...(rev.options.length > 1 ? [{ type: 'button', style: 'secondary', action: pb('ほかの案も見る', `m=more&r=${rev.id}`) }] : []),
      ],
    },
  });
  return { type: 'flex', altText: `今月の見直し案（${reviews.length}件）`, contents: { type: 'carousel', contents: reviews.slice(0, 12).map(bubble) } };
}

/**
 * 新着表示の対象（ジョブメドレーのみ）：掲載中・原稿あり・直近1か月以内に直していない・反映待ちの改善案がない。
 * 「直した」には、媒体で直した日（カルテ）と、原稿をつくった・改善案を反映した日（新しい原稿）を数える
 */
export async function refreshCandidates(db, organizationId) {
  return db.query(
    `SELECT j.id, j.job_type, j.employment_type, j.refresh_remove, f.name AS facility_name
       FROM job_postings j JOIN facilities f ON f.id = j.facility_id
      WHERE f.organization_id = $1 AND j.status = 'active'
        AND EXISTS (SELECT 1 FROM manuscripts m WHERE m.job_posting_id = j.id)
        AND NOT EXISTS (SELECT 1 FROM manuscripts m WHERE m.job_posting_id = j.id AND m.created_at >= now() - interval '1 month')
        AND (j.last_edited_at IS NULL OR j.last_edited_at < ((now() AT TIME ZONE 'Asia/Tokyo')::date - interval '1 month')::date)
        AND NOT EXISTS (SELECT 1 FROM revision_requests q WHERE q.job_posting_id = j.id AND q.status = 'queued' AND q.field_key <> 'scout')
      ORDER BY f.id, j.id`,
    [organizationId],
  );
}

function refreshAskMessage(run, jobs) {
  return {
    type: 'flex',
    altText: '【今月の新着表示】新着として表示し直してよいですか？',
    contents: {
      type: 'bubble',
      header: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: '【今月の新着表示】', weight: 'bold', color: '#06C755' }] },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: '次の求人を「新着」として表示し直します。よろしいですか？', wrap: true, size: 'sm' },
          { type: 'text', text: 'ジョブメドレー', weight: 'bold', size: 'sm', margin: 'md' },
          ...jobs.slice(0, 20).map((j) => ({ type: 'text', text: `・${jobLabel(j)}`, wrap: true, size: 'sm' })),
          { type: 'text', text: '※求人の内容は変わりません。', size: 'xs', color: '#57606a', margin: 'md' },
        ],
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'button', style: 'primary', color: '#06C755', action: pb('新着にする', `m=refresh&run=${run.id}&a=ok`) },
          { type: 'button', style: 'secondary', action: pb('今月はしない', `m=refresh&run=${run.id}&a=skip`) },
        ],
      },
    },
  };
}

/** 1回の配信にまとめるメッセージ（月報・見直し案・スカウトの作戦・新着表示の案内。最大5つ＝LINEの1回の上限） */
export async function bundleMessages(db, run, env = {}) {
  const messages = [];
  if (run.report?.hasData) messages.push(reportMessage(run, env));
  const reviews = await db.query(
    `SELECT r.*, j.job_type, j.employment_type, f.name AS facility_name
       FROM revision_requests r JOIN job_postings j ON j.id = r.job_posting_id JOIN facilities f ON f.id = j.facility_id
      WHERE r.monthly_run_id = $1 AND r.status = 'proposed' AND jsonb_array_length(r.options) > 0
      ORDER BY f.id, j.id`,
    [run.id],
  );
  if (reviews.length) messages.push(text(MONTHLY_TEXTS.reviewsIntro(monthlyLimitOf(env))), reviewsMessage(reviews));
  const strategies = await strategiesForRun(db, run.id);
  if (strategies.length) messages.push(strategyMessage(strategies));
  const targets = await refreshCandidates(db, run.organization_id);
  if (targets.length) messages.push(refreshAskMessage(run, targets));
  return { messages, refreshJobIds: targets.map((t) => t.id), strategyIds: strategies.slice(0, 12).map((s) => s.id) };
}

/**
 * 準備ができた毎月の配信を送る（定期実行・LINEの受信のたびに呼ぶ）。
 * 総括・課題・目標ができ（または作れず）、見直し案が全部できた（または作れなかった）ら送る。26時間たったら、できた分だけで送る
 */
export async function checkMonthlyBundles(db, { env = {}, push = null, log = console.error } = {}) {
  if (!push) return { sent: 0 };
  const runs = await db.query(
    `UPDATE monthly_runs r SET status = 'sending'
      WHERE r.status = 'preparing'
        AND (
          ((r.insights IS NOT NULL OR r.insights_error IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM revision_requests q WHERE q.monthly_run_id = r.id AND q.status = 'proposing')
            AND NOT EXISTS (SELECT 1 FROM scout_strategies s WHERE s.monthly_run_id = r.id AND s.status = 'proposing'))
          OR r.created_at < now() - make_interval(hours => $1)
        )
      RETURNING r.*`,
    [PREPARE_TIMEOUT_HOURS],
  );
  let sent = 0;
  for (const run of runs) {
    try {
      const { messages, refreshJobIds, strategyIds } = await bundleMessages(db, run, env);
      const to = messages.length ? await memberUserIds(db, run.organization_id) : [];
      let delivered = 0;
      for (const u of to) {
        try {
          await push(u, messages);
          delivered += 1;
        } catch (err) {
          log(err);
        }
      }
      const failed = to.length > 0 && delivered === 0;
      const note = !messages.length ? '送るものがありません' : !to.length ? '送り先の登録者がいません' : failed ? 'LINEで送れませんでした' : null;
      await db.query(
        'UPDATE monthly_runs SET status = $2, sent_at = now(), error = $3, refresh_job_ids = $4::jsonb WHERE id = $1',
        [run.id, failed ? 'failed' : 'sent', note, JSON.stringify(failed ? [] : refreshJobIds)],
      );
      if (!failed && messages.length && to.length) {
        sent += 1;
        await markShown(db, strategyIds);
      }
    } catch (err) {
      log(err);
      await db.query("UPDATE monthly_runs SET status = 'failed', error = $2 WHERE id = $1", [run.id, String(err?.message ?? err).slice(0, 1000)]).catch(log);
    }
  }
  return { sent };
}

// ───── 新着表示のボタン ─────

/** 運営への新着表示のお願い（実行システムができるまでは、運営が管理画面で1文字変える） */
export function refreshAdminNotice(run, org, jobs) {
  const field = fieldLabel(org.refresh_field || 'duties');
  const lines = jobs.map((j) => `・${jobLabel(j)}：全角スペースを${j.refresh_remove ? '消す' : '足す'}`);
  return [
    text(`【新着表示のお願い】${org.name}（契約#${run.organization_id}）\nジョブメドレーの管理画面で、次の求人の「${field}」の文末を1文字だけ変えて保存してください（求人の内容は変わりません。給与・時間・休日などの条件の欄には触れません）。\n${lines.join('\n')}`),
    {
      type: 'template',
      altText: '新着にしたら押してください',
      template: { type: 'buttons', text: '保存して新着になったら押してください。会員にお知らせします。', actions: [pb('新着にしました', `m=refreshed&run=${run.id}`)] },
    },
  ];
}

/** 会員の［新着にする］［今月はしない］（最初の1回だけ有効） */
export async function refreshAction(params, member, userId, ctx) {
  if (member.organization_status === 'paused') return [text(REFRESH_TEXTS.paused)];
  const runId = Number(params.get('run'));
  const answer = params.get('a');
  if (!Number.isInteger(runId) || !['ok', 'skip'].includes(answer)) return [text(REFRESH_TEXTS.expired)];
  const [run] = await ctx.db.query(
    `UPDATE monthly_runs SET refresh_answer = $3, refresh_answered_by = $4, refresh_answered_at = now()
      WHERE id = $1 AND organization_id = $2 AND status = 'sent' AND refresh_answer IS NULL
        AND sent_at > now() - interval '31 days' AND jsonb_array_length(refresh_job_ids) > 0
      RETURNING *`,
    [runId, member.organization_id, answer, userId],
  );
  if (!run) {
    const [cur] = await ctx.db.query('SELECT refresh_answer FROM monthly_runs WHERE id = $1 AND organization_id = $2', [runId, member.organization_id]);
    if (cur?.refresh_answer === 'ok') return [text(REFRESH_TEXTS.alreadyOk)];
    if (cur?.refresh_answer === 'skip') return [text(REFRESH_TEXTS.alreadySkip)];
    return [text(REFRESH_TEXTS.expired)];
  }
  if (answer === 'skip') return [text(REFRESH_TEXTS.skipped)];
  // 案内のあとで見直しを反映した（反映待ちの）求人は、それで新着になるので外す
  const jobs = await ctx.db.query(
    `SELECT j.id, j.job_type, j.employment_type, j.refresh_remove, f.name AS facility_name
       FROM job_postings j JOIN facilities f ON f.id = j.facility_id
      WHERE j.id IN (SELECT jsonb_array_elements_text($1::jsonb)::int) AND f.organization_id = $2 AND j.status = 'active'
        AND NOT EXISTS (
          SELECT 1 FROM revision_requests q
           WHERE q.job_posting_id = j.id AND q.field_key <> 'scout' AND (q.status = 'queued' OR (q.status = 'applied' AND q.applied_at >= $3)))
      ORDER BY f.id, j.id`,
    [JSON.stringify(run.refresh_job_ids ?? []), run.organization_id, run.sent_at],
  );
  if (!jobs.length) {
    await ctx.db.query(
      "UPDATE monthly_runs SET refresh_job_ids = '[]'::jsonb, refresh_done_job_ids = '[]'::jsonb, refresh_done_at = now(), refresh_done_by = 'system' WHERE id = $1",
      [run.id],
    );
    return [text(REFRESH_TEXTS.nothing)];
  }
  await ctx.db.query('UPDATE monthly_runs SET refresh_job_ids = $2::jsonb WHERE id = $1', [run.id, JSON.stringify(jobs.map((j) => j.id))]);
  const [org] = await ctx.db.query('SELECT name, refresh_field FROM organizations WHERE id = $1', [run.organization_id]);
  const notice = refreshAdminNotice(run, org, jobs);
  await Promise.all(adminIds(ctx.env).map((id) => ctx.line.push(id, notice).catch(ctx.log)));
  return [text(REFRESH_TEXTS.accepted)];
}

/** 運営の［新着にしました］：新着にした日を残し、次は1文字の変え方を逆にする。答えた会員に知らせる */
/** 新着表示を済みにして、［新着にする］を押した人に知らせる（LINEの［新着にしました］とカルテのページから）。済んでいれば null */
export async function completeRefresh(db, { runId, adminId, push = null, log = console.error }) {
  const [run] = await db.query(
    `UPDATE monthly_runs SET refresh_done_at = now(), refresh_done_by = $2, refresh_done_job_ids = refresh_job_ids
      WHERE id = $1 AND refresh_answer = 'ok' AND refresh_done_at IS NULL RETURNING *`,
    [Number(runId), adminId],
  );
  if (!run) return null;
  const ids = (run.refresh_job_ids ?? []).map(Number);
  await db.query('UPDATE job_postings SET refreshed_at = now(), refresh_remove = NOT refresh_remove, updated_at = now() WHERE id = ANY($1::int[])', [ids]);
  if (run.refresh_answered_by && push) await push(run.refresh_answered_by, [text(REFRESH_TEXTS.done(ids.length))]).catch(log);
  return run;
}

export async function adminRefreshedAction(params, adminId, ctx) {
  const run = await completeRefresh(ctx.db, { runId: params.get('run'), adminId, push: ctx.line.push, log: ctx.log });
  return [text(run ? REFRESH_TEXTS.adminDone(run.organization_id) : REFRESH_TEXTS.adminAlready)];
}

/** 会員ページの月報（その契約の、送った月報だけ） */
export async function memberReport(db, organizationId, runId) {
  const id = Number(runId);
  if (!Number.isInteger(id)) return null;
  const [run] = await db.query(
    "SELECT id, report, insights FROM monthly_runs WHERE id = $1 AND organization_id = $2 AND status = 'sent' AND (report->>'hasData')::boolean",
    [id, organizationId],
  );
  if (!run) return null;
  const { orgName, ...report } = run.report;
  return { id: run.id, ...report, insights: run.insights ?? null };
}

