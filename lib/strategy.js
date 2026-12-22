// 毎月のスカウトの作戦（指示書16章）。毎月はじめの配信（lib/monthly.js）に合わせて、求人ごとに
// 「推すポイント3つ」と「相手の層ごとの切り口」をつくる（Opusの最大品質・バッチ）。
// - つくるのは、掲載中で、原稿があり、カルテのスカウトの欄（作戦と送る相手）が埋まっている求人だけ
// - 会員には毎月の配信の中で見せ、［この作戦で送る］［直す］を出す（会員ページでも選べる。週次レポートでも返事待ちを知らせる）
// - 選ばれるまでは使わない（会員の確認なしにスカウトの作戦を変えない＝指示書3章。会員が決めたことが、1通ずつ確認なしで送ることの根拠になる）。
//   選ばれないあいだは、カルテのスカウトの欄と、前に選ばれた作戦のまま送る
// - ［この作戦で送る］は見直しの回数に数えない（毎月の運用のため）。［直す］は見直しの依頼の入口（1回に数える。原稿の直しとまとめて頼める）
// - 会員の依頼でスカウトの作戦と送る相手を変えたときは、その求人の作戦を外す（会員の最新の指示を優先。lib/revisions.js）
// - スカウト文づくり（lib/scouts.js）は、カルテのスカウトの欄に加えて、使うことになった最新の作戦を見る
// - スカウトの費用は回数で区切るので、仕組みからの改善案の上限金額（lib/usage.js）には足さない
import { createBatch, messageResult } from './brain/claude.js';
import { creativeFallbackEffort, taskConfig } from './brain/models.js';
import { FIELDS, manuscriptUserContent, visibleText } from './brain/manuscript.js';
import { resultError } from './brain/jobs.js';
import { buildManuscriptInput } from './karte.js';
import { metricsContext, seasonNote } from './metrics.js';
import { jstToday, monthLabel, prevMonth } from './weeks.js';

export const STRATEGY_MAX_AGE_DAYS = 62; // これより古い作戦は使わない（止まっていた契約など）
export const LAYERS = ['経験者', '無資格・未経験', 'ブランクあり'];

const text = (t) => ({ type: 'text', text: t });
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const pb = (label, data, displayText = label) => ({ type: 'postback', label, data, displayText });
const jobLabel = (j) => `${j.facility_name}・${j.job_type}${j.employment_type ? `（${j.employment_type}）` : ''}`;

export const STRATEGY_TEXTS = {
  note: '［この作戦で送る］を押すと、今月はこの作戦で送ります。押すまでは、いまの作戦のまま送ります（会員ページでも選べます）。直すときは［直す］から、原稿の直しとまとめて1回で頼めます（見直しの1回に数えます）。',
  adopted: (job) => `この作戦で送ります（${job}）。`,
  already: 'この作戦で送ることになっています。',
  dropped: 'スカウトの作戦と送る相手が変わったため、この作戦は使いません。',
  superseded: '新しい作戦が届いています。新しいほうからお選びください（会員ページでも選べます）。',
  pending: (labels) => `今月のスカウトの作戦が、まだ選ばれていません（${labels.join('、')}）。会員ページか、毎月の配信のカードの［この作戦で送る］で切り替わります。選ぶまでは、いまの作戦のまま送ります。`,
  expired: 'この案内は使えなくなりました。',
  paused: 'お支払いが確認できないため、受け付けを止めています。［契約・担当者］→［カードの変更］から手続きしてください。',
};

export const STRATEGY_SYSTEM = `あなたは、医療・障害福祉に特化した採用代行会社OMINASの採用コンサルタントです。ジョブメドレーのスカウトの「今月の作戦」を、求人ごとにつくります。作戦は、このあと1通ずつスカウト文を書くときの方針になります（スカウト文はテンプレートを使わず、相手のプロフィールに合わせて書きます）。

【つくるもの】
- 推すポイントを3つ。【求人の情報】と【いまの原稿】にある事実だけから選ぶ（給与・時間・休日などを盛らない。書かれていないことはつくらない）。時期（季節の動き）と、これまでのスカウトの数字をふまえて、いま響きやすい順に並べる。
- 相手の層ごとの切り口。層は「経験者」「無資格・未経験」「ブランクあり」の3つから、【いまのスカウトの作戦と送る相手】の送る相手の条件に入る層だけを使う（条件で資格や経験が必須なら「無資格・未経験」は書かない）。それぞれ、その層の人に最初に何を伝えるかを1〜2文で。
- ねらいを1〜2文。なぜこの作戦にしたか（時期・数字・求人の強み）。数字がないときは、数字にふれない。

【守ること】
- 送る相手の条件は変えない（条件を決めるのは会員）。条件の外の人に向けた切り口は書かない。
- 【先月の作戦】があれば、数字を見て、続けること・変えることを決める（同じ作戦のくり返しにしない）。
- 性別や年齢を限定する表現は使わない（法律で認められた例外を除く）。
- 「ご経歴を拝見し」のような言い回しは使わない。
- 会員がLINEで読むので、推すポイントは1つ40文字くらいまで、切り口は1つ60文字くらいまで。

【出力形式】（見出しの文字は変えない。ほかのことは書かない）
【ねらい】
（1〜2文）
【推すポイント】
1. …
2. …
3. …
【切り口】
・経験者：…
・無資格・未経験：…
・ブランクあり：…`;

const MANUSCRIPT_KEYS = ['title', 'appeal', 'duties', 'salaryNote', 'benefits', 'training', 'hours', 'holidays', 'requirements', 'welcome'];

/** 原稿のうち、作戦とスカウト文に使うところ（訴求文は見た目の文字を短くして） */
export function manuscriptExcerpt(fields = {}, labels = {}) {
  return MANUSCRIPT_KEYS.filter((k) => fields[k])
    .map((k) => {
      const v = k === 'appeal' ? visibleText(fields[k]).replace(/\s+/g, ' ').slice(0, 800) : String(fields[k]).slice(0, 600);
      return `■ ${labels[k] ?? k}\n${v}`;
    })
    .join('\n\n');
}

/** 頭脳への依頼（Opusの最大品質。毎回同じ指示はキャッシュ） */
export function strategyParams({ input, manuscript = '', scoutPlan, previous = null, metricsText = '', angleMix = '', month, env = {}, effort }) {
  const cfg = taskConfig('creative', env);
  const jobInfo = manuscriptUserContent(input)
    .replace(/^[^\n]*\n\n/, '')
    .replace(/【掲載中のほかの求人のタイトル】[\s\S]*?(?=【その他メモ】)/, '');
  const content = `【対象の月】${monthLabel(month)}（${seasonNote(Number(month.slice(5, 7)))}）

【求人の情報】
${jobInfo}

【いまの原稿】
${manuscript || '（まだありません）'}

【いまのスカウトの作戦と送る相手】
${scoutPlan}

【先月の作戦】
${previous ? strategyText(previous) : 'なし'}

【スカウトの数字】
${metricsText || 'まだ数字がありません'}

【先月つくったスカウト文の切り口】
${angleMix || '記録なし'}`;
  return {
    model: cfg.model,
    effort: effort || cfg.effort,
    maxTokens: cfg.maxTokens,
    system: [{ type: 'text', text: STRATEGY_SYSTEM, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content }],
  };
}

/** 答えを、ねらい・推すポイント・切り口に分ける */
export function parseStrategy(raw) {
  const s = String(raw ?? '');
  const block = (name) => s.match(new RegExp(`【${name}】[ \\t]*\\n([\\s\\S]*?)(?=\\n【(?:ねらい|推すポイント|切り口)】|\\s*$)`))?.[1]?.trim() ?? '';
  const aim = block('ねらい').replace(/\s*\n\s*/g, '');
  const points = block('推すポイント')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:\d+\s*[.．、)）]|[・\-*])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 3);
  const angles = block('切り口')
    .split('\n')
    .map((l) => l.replace(/^\s*[・\-*]\s*/, '').trim().match(/^(経験者|無資格・未経験|ブランクあり)\s*[:：]\s*(.+)$/))
    .filter(Boolean)
    .map((m) => ({ layer: m[1], text: m[2].trim() }));
  return { aim, points, angles };
}

/** 作戦を1つの文に（スカウト文づくりとカルテのページで使う） */
export function strategyText(st) {
  if (!st) return '';
  return [
    `推すポイント：\n${(st.points ?? []).map((p, i) => `${i + 1}. ${p}`).join('\n')}`,
    st.angles?.length ? `切り口：\n${st.angles.map((a) => `・${a.layer}：${a.text}`).join('\n')}` : null,
    st.aim ? `ねらい：${st.aim}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

/** 使うことになった最新の作戦（なければ null） */
export async function currentStrategy(db, jobPostingId) {
  const [row] = await db.query(
    `SELECT * FROM scout_strategies
      WHERE job_posting_id = $1 AND status = 'adopted' AND created_at > now() - make_interval(days => $2)
      ORDER BY adopted_at DESC, id DESC LIMIT 1`,
    [Number(jobPostingId), STRATEGY_MAX_AGE_DAYS],
  );
  return row ?? null;
}

/** 先月つくったスカウト文の切り口ごとの数（求人ごと） */
async function angleMixText(db, jobPostingId, now) {
  const thisMonth = `${jstToday(now).slice(0, 7)}-01T00:00:00+09:00`;
  const lastMonth = `${prevMonth(now)}-01T00:00:00+09:00`;
  const rows = await db.query(
    `SELECT coalesce(angle, 'その他') AS angle, count(*)::int AS n FROM scout_drafts
      WHERE job_posting_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
      GROUP BY 1 ORDER BY 2 DESC`,
    [jobPostingId, lastMonth, thisMonth],
  );
  return rows.map((r) => `${r.angle} ${r.n}通`).join('・');
}

async function createStrategyBatch(row, params, { env, fetchImpl, sleep }) {
  return createBatch({ apiKey: env.ANTHROPIC_API_KEY, requests: [{ customId: `stg-${row.id}`, params }], fetchImpl, sleep });
}

const setFailed = (db, id, message) =>
  db.query("UPDATE scout_strategies SET status = 'failed', error = $2 WHERE id = $1 AND status = 'proposing'", [id, String(message).slice(0, 1000)]);

/** 作戦の依頼の中身（つくり直しでも同じものを使う） */
async function strategyRequest(db, row, { env, now, effort }) {
  const [job] = await db.query('SELECT scout_plan FROM job_postings WHERE id = $1', [row.job_posting_id]);
  const input = await buildManuscriptInput(db, row.job_posting_id);
  const [latest] = await db.query('SELECT fields FROM manuscripts WHERE job_posting_id = $1 ORDER BY id DESC LIMIT 1', [row.job_posting_id]);
  const labels = Object.fromEntries(FIELDS.map((f) => [f.key, f.label]));
  const [prev] = await db.query(
    "SELECT strategy FROM scout_strategies WHERE job_posting_id = $1 AND status = 'adopted' AND id <> $2 ORDER BY adopted_at DESC LIMIT 1",
    [row.job_posting_id, row.id],
  );
  return strategyParams({
    input,
    manuscript: manuscriptExcerpt(latest?.fields ?? {}, labels),
    scoutPlan: job?.scout_plan ?? '',
    previous: prev?.strategy ?? null,
    metricsText: row.context ?? '',
    angleMix: await angleMixText(db, row.job_posting_id, now),
    month: jstToday(now).slice(0, 7),
    env,
    effort,
  });
}

/**
 * 毎月の配信に合わせて、求人ごとの作戦づくりを始める（lib/monthly.js の runMonthly から）。
 * @param {{ run: object, metrics: object, lastWeek: string }} ctx 月報の数字（求人ごと・週ごと）
 * @returns {Promise<number>} 始めた数
 */
export async function startStrategies(db, { run, metrics = {}, lastWeek, now = new Date(), env = {}, fetchImpl = fetch, sleep, log = console.error }) {
  if (!env.ANTHROPIC_API_KEY) return 0;
  const jobs = await db.query(
    `SELECT j.id FROM job_postings j JOIN facilities f ON f.id = j.facility_id
      WHERE f.organization_id = $1 AND j.status = 'active' AND coalesce(btrim(j.scout_plan), '') <> ''
        AND EXISTS (SELECT 1 FROM manuscripts m WHERE m.job_posting_id = j.id)
      ORDER BY f.id, j.id`,
    [run.organization_id],
  );
  let started = 0;
  for (const j of jobs) {
    const context = lastWeek ? metricsContext(metrics[j.id]?.jobmedley ?? {}, lastWeek, { weeks: 8 }) : '';
    const [row] = await db.query(
      `INSERT INTO scout_strategies (organization_id, job_posting_id, monthly_run_id, context) VALUES ($1, $2, $3, $4)
       ON CONFLICT (monthly_run_id, job_posting_id) DO NOTHING RETURNING *`,
      [run.organization_id, j.id, run.id, context],
    );
    if (!row) continue;
    try {
      const params = await strategyRequest(db, row, { env, now });
      const batch = await createStrategyBatch(row, params, { env, fetchImpl, sleep });
      await db.query('UPDATE scout_strategies SET batch_id = $2 WHERE id = $1', [row.id, batch.id]);
      started += 1;
    } catch (err) {
      log(err);
      await setFailed(db, row.id, err?.message ?? err);
    }
  }
  return started;
}

/** バッチの結果を受け取る。最大品質で切れたら、1段下げて1回だけつくり直す */
export async function finishStrategy(db, row, result, { env = {}, log = console.error, fetchImpl = fetch, sleep, now = new Date() } = {}) {
  try {
    const r = result?.result;
    if (r?.type !== 'succeeded') throw new Error(resultError(r));
    let res;
    try {
      res = messageResult(r.message);
    } catch (err) {
      const fallback = creativeFallbackEffort(env);
      if (err?.type === 'truncated' && fallback && !row.effort) {
        try {
          const params = await strategyRequest(db, row, { env, now, effort: fallback });
          const batch = await createStrategyBatch(row, params, { env, fetchImpl, sleep });
          const rows = await db.query(
            "UPDATE scout_strategies SET batch_id = $2, effort = $3, checked_at = NULL WHERE id = $1 AND status = 'proposing' RETURNING id",
            [row.id, batch.id, fallback],
          );
          if (rows.length) return 'resubmitted';
        } catch (e) {
          log(e);
        }
      }
      throw err;
    }
    const st = parseStrategy(res.text);
    if (st.points.length < 2 || !st.angles.length) throw new Error('作戦の形になっていませんでした（推すポイントか切り口がありません）');
    await db.query(
      "UPDATE scout_strategies SET status = 'proposed', strategy = $2::jsonb, usage = $3::jsonb WHERE id = $1 AND status = 'proposing'",
      [row.id, JSON.stringify(st), JSON.stringify(res.usage ?? {})],
    );
    return 'done';
  } catch (err) {
    log(err);
    await setFailed(db, row.id, err?.message ?? err);
    return 'failed';
  }
}

/** 毎月の配信に入れる作戦（できたもの） */
export async function strategiesForRun(db, runId) {
  return db.query(
    `SELECT s.*, j.job_type, j.employment_type, f.name AS facility_name
       FROM scout_strategies s JOIN job_postings j ON j.id = s.job_posting_id JOIN facilities f ON f.id = j.facility_id
      WHERE s.monthly_run_id = $1 AND s.status = 'proposed' AND j.status = 'active'
      ORDER BY f.id, j.id`,
    [runId],
  );
}

/** LINEのメッセージ（求人ごとに1枚。最大12件） */
export function strategyMessage(rows) {
  const bubble = (s) => ({
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      contents: [
        { type: 'text', text: '今月のスカウトの作戦', weight: 'bold', color: '#06C755', size: 'sm' },
        { type: 'text', text: jobLabel(s), weight: 'bold', wrap: true, size: 'sm' },
      ],
    },
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: [
        ...(s.strategy.aim ? [{ type: 'text', text: short(s.strategy.aim, 200), size: 'xs', color: '#57606a', wrap: true }, { type: 'separator', margin: 'md' }] : []),
        { type: 'text', text: '推すポイント', weight: 'bold', size: 'sm', margin: 'md' },
        ...s.strategy.points.map((p, i) => ({ type: 'text', text: `${i + 1}. ${short(p, 80)}`, size: 'sm', wrap: true })),
        { type: 'text', text: '切り口', weight: 'bold', size: 'sm', margin: 'md' },
        ...s.strategy.angles.map((a) => ({ type: 'text', text: `・${a.layer}：${short(a.text, 90)}`, size: 'sm', wrap: true })),
        { type: 'text', text: STRATEGY_TEXTS.note, size: 'xxs', color: '#57606a', wrap: true, margin: 'lg' },
      ],
    },
    footer: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: [
        { type: 'button', style: 'primary', color: '#06C755', action: pb('この作戦で送る', `m=stg&s=${s.id}`) },
        { type: 'button', style: 'secondary', action: pb('直す', `m=fix&j=${s.job_posting_id}`, 'スカウトの作戦を直す') },
      ],
    },
  });
  return { type: 'flex', altText: `今月のスカウトの作戦（${rows.length}件）`, contents: { type: 'carousel', contents: rows.slice(0, 12).map(bubble) } };
}

/** 配信で見せた作戦に印をつける（会員が選べるのは、見せた作戦だけ） */
export async function markShown(db, ids) {
  if (!ids.length) return;
  await db.query('UPDATE scout_strategies SET shown_at = now() WHERE id = ANY($1::int[]) AND shown_at IS NULL', [ids]);
}

/**
 * 会員が作戦を選ぶ（LINEの［この作戦で送る］と会員ページから）。見直しの回数には数えない。
 * 新しい作戦が届いていたら、古いほうは選べない。
 * @returns {Promise<{ ok: boolean, text: string }>}
 */
export async function adoptStrategy(db, { id, organizationId, userId }) {
  const sid = Number(id);
  if (!Number.isInteger(sid)) return { ok: false, text: STRATEGY_TEXTS.expired };
  const [cur] = await db.query('SELECT id, job_posting_id, status FROM scout_strategies WHERE id = $1 AND organization_id = $2', [sid, organizationId]);
  if (!cur) return { ok: false, text: STRATEGY_TEXTS.expired };
  if (cur.status === 'adopted') return { ok: false, text: STRATEGY_TEXTS.already };
  if (cur.status === 'dropped') return { ok: false, text: STRATEGY_TEXTS.dropped };
  const [newer] = await db.query(
    "SELECT 1 FROM scout_strategies WHERE job_posting_id = $1 AND id > $2 AND status IN ('proposed', 'adopted') AND shown_at IS NOT NULL LIMIT 1",
    [cur.job_posting_id, sid],
  );
  if (newer) return { ok: false, text: STRATEGY_TEXTS.superseded };
  const [row] = await db.query(
    `UPDATE scout_strategies s SET status = 'adopted', adopted_at = now(), adopted_by = $3
       FROM job_postings j, facilities f
      WHERE s.id = $1 AND s.organization_id = $2 AND s.status = 'proposed' AND s.shown_at IS NOT NULL
        AND j.id = s.job_posting_id AND f.id = j.facility_id
      RETURNING s.id, j.job_type, j.employment_type, f.name AS facility_name`,
    [sid, organizationId, userId],
  );
  if (row) return { ok: true, text: STRATEGY_TEXTS.adopted(jobLabel(row)) };
  const [again] = await db.query('SELECT status FROM scout_strategies WHERE id = $1', [sid]);
  if (again?.status === 'adopted') return { ok: false, text: STRATEGY_TEXTS.already };
  return { ok: false, text: STRATEGY_TEXTS.expired };
}

/** 会員の［この作戦で送る］（m=stg&s=） */
export async function strategyAction(params, member, userId, ctx) {
  if (member.organization_status === 'paused') return [text(STRATEGY_TEXTS.paused)];
  const r = await adoptStrategy(ctx.db, { id: params.get('s'), organizationId: member.organization_id, userId });
  return [text(r.text)];
}

/**
 * 求人ごとの作戦：いま使っているもの（会員が選んだ最新）と、返事待ちの案（それより新しく、見せたもの）。
 * 会員ページ・カルテのページ・週次レポートで使う。
 * @returns {Promise<Record<number, { current: object|null, pending: object|null }>>}
 */
export async function strategiesByJob(db, { organizationId = null } = {}) {
  const rows = await db.query(
    `SELECT DISTINCT ON (s.job_posting_id, s.status) s.id, s.organization_id, s.job_posting_id, s.status, s.strategy, s.adopted_at, s.adopted_by, s.shown_at,
            j.job_type, j.employment_type, f.name AS facility_name
       FROM scout_strategies s JOIN job_postings j ON j.id = s.job_posting_id JOIN facilities f ON f.id = j.facility_id
      WHERE s.status IN ('proposed', 'adopted') AND s.shown_at IS NOT NULL AND j.status = 'active'
        AND s.created_at > now() - make_interval(days => $1)
        AND ($2::int IS NULL OR s.organization_id = $2::int)
      ORDER BY s.job_posting_id, s.status, s.id DESC`,
    [STRATEGY_MAX_AGE_DAYS, organizationId],
  );
  const out = {};
  for (const r of rows) {
    const e = (out[r.job_posting_id] ??= { current: null, pending: null });
    if (r.status === 'adopted') e.current = r;
    else e.pending = r;
  }
  for (const e of Object.values(out)) if (e.pending && e.current && e.current.id > e.pending.id) e.pending = null;
  return out;
}

/** 返事待ちの作戦がある求人（週次レポートで知らせる） */
export async function pendingStrategyLabels(db, organizationId) {
  const by = await strategiesByJob(db, { organizationId });
  return Object.values(by)
    .filter((e) => e.pending)
    .map((e) => jobLabel(e.pending));
}

/** 会員の依頼でスカウトの作戦と送る相手を変えたとき、その求人の作戦を外す */
export async function dropStrategies(db, jobPostingId) {
  await db.query("UPDATE scout_strategies SET status = 'dropped' WHERE job_posting_id = $1 AND status IN ('proposing', 'proposed', 'adopted')", [Number(jobPostingId)]);
}
