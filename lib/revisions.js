// 会員がLINEのボタンだけで原稿を見直す流れ（リッチメニューの［ジョブメドレー管理］）。
// 求人を選ぶ → 見直す項目を選ぶ → 理由を選ぶ → 頭脳が案を3つつくる（バッチに出し、できたら送る）→ 案を選ぶ → 確認 → 反映待ち
// ジョブメドレーの管理画面への反映は、実行システム（VPS）ができるまでは運営が行い、［反映しました］で会員に知らせる。
// 確認ボタンは最初の1回だけ有効（担当者が何人いても二重に動かない）。
// 仕組みからの改善案（週次レポートの効果不良＝weekly、毎月の見直し＝monthly）も同じ流れで選んで反映する。
import { FIELDS, checkManuscript, revisionParams, parseRevisionOptions, parseRevisionInsight, visibleText } from './brain/manuscript.js';
import { buildManuscriptInput } from './karte.js';
import { getManuscript, resultError } from './brain/jobs.js';
import { createBatch, messageResult } from './brain/claude.js';
import { creativeFallbackEffort } from './brain/models.js';

/** 会員が見直しを頼める項目（条件そのもの＝給与・時間・休日などは、事実なので頭脳に書き換えさせない） */
export const REVISABLE = ['title', 'appeal', 'duties', 'training', 'benefits', 'welcome'];

export const REASONS = {
  more: '応募を増やしたい',
  season: '時期に合わせたい',
  readable: '読みやすくしたい',
  differ: 'ほかの求人と差をつけたい',
};

/** 仕組みからの改善案の理由（会員の依頼の上限には数えない） */
export const SYSTEM_REASONS = {
  weekly: '効果不良の見直し',
  monthly: '毎月の見直し（時期と数字をふまえて）',
};
export const reasonLabel = (r) => REASONS[r] ?? SYSTEM_REASONS[r] ?? r;

// 会員からの見直しの依頼は月4回まで（1回で3案つくる。AIの費用を抑えるため。環境変数 REVISION_MONTHLY_LIMIT で変えられる）
export const DEFAULT_DAILY_LIMIT = 4;
export const DEFAULT_MONTHLY_LIMIT = 4;
export const PROPOSAL_DAYS = 7;

export const REVISION_TEXTS = {
  noJobs: 'まだ原稿のある求人がありません。初期設計の打ち合わせで原稿をつくると、ここから見直せるようになります。',
  chooseJob: 'どの求人の原稿を見直しますか？',
  chooseField: (job) => `「${job}」のどこを見直しますか？`,
  chooseReason: (job, field) => `「${job}」の${field}ですね。見直したい理由を選んでください。`,
  started: '改善案をつくっています。できたらこのトークでお知らせします（混み具合により、数分〜1時間ほどかかります）。',
  busy: 'この項目の改善案をいまつくっています。できたらお知らせします。',
  limit: (n) => `今日の改善案の依頼は${n}回までです。明日またお試しください。`,
  monthlyLimit: (n) => `今月の原稿の見直しの依頼は、${n}回までです。来月1日からまた頼めます。\n毎週・毎月の改善案は、これとは別にお送りします。`,
  remaining: (k) => `（今月はあと${k}回頼めます）`,
  reuse: '先日つくった、同じ項目・同じ理由の改善案があります。ここから選べます（回数は使いません）。',
  reuseNew: (k) => `新しい案をつくることもできます。今月の回数を1回使います（あと${k}回）。`,
  notFound: 'この求人は見つかりませんでした。メニューの［ジョブメドレー管理］から選び直してください。',
  paused: 'お支払いが確認できないため、原稿の見直しを止めています。［契約・担当者］→［カードの変更］から手続きしてください。',
  ready: (job, field, n) => `「${job}」の${field}の改善案が${n}つできました。使いたい案の［この案にする］を押してください。`,
  failed: '改善案をつくれませんでした。少し時間をおいて、もう一度お試しください。',
  confirm: (n, job, field) => `案${n}で「${job}」の${field}を反映します。よろしいですか？`,
  accepted: '受け付けました。ジョブメドレーに反映したらお知らせします。',
  alreadyAccepted: 'この改善案はすでに受け付けています。',
  expired: 'この改善案は使えなくなりました。もう一度［ジョブメドレー管理］から依頼してください。',
  canceled: 'やめました。また必要なときに［ジョブメドレー管理］から依頼してください。',
  applied: (job, field) => `ジョブメドレーの原稿に反映しました（${job}・${field}）。`,
  weeklyReady: (job, field, n) => `【改善案】${job}\n「${field}」の改善案を${n}つつくりました。使いたい案の［この案にする］を押してください。`,
  adminApplied: (id) => `反映済みにして、会員にお知らせしました（依頼#${id}）。`,
  adminAlready: (id) => `依頼#${id}はすでに反映済みか、受け付け前です。`,
};

const text = (t) => ({ type: 'text', text: t });
const fieldLabel = (key) => FIELDS.find((f) => f.key === key)?.label ?? key;
const short = (s, n = 20) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const pb = (label, data, displayText = label) => ({ type: 'postback', label: short(label), data, displayText: displayText.slice(0, 300) });
const quick = (body, actions) => ({ type: 'text', text: body, quickReply: { items: actions.slice(0, 13).map((action) => ({ type: 'action', action })) } });

export const jobLabel = (j) => `${j.facility_name}・${j.job_type}${j.employment_type ? `（${j.employment_type}）` : ''}`;

const JOB_SQL = `SELECT j.id, j.job_type, j.employment_type, f.name AS facility_name,
       (SELECT m.id FROM manuscripts m WHERE m.job_posting_id = j.id ORDER BY m.id DESC LIMIT 1) AS manuscript_id
  FROM job_postings j JOIN facilities f ON f.id = j.facility_id
 WHERE f.organization_id = $1 AND j.status <> 'stopped'`;

/** 会員の契約の求人のうち、原稿があるもの */
export async function listMemberJobs(db, organizationId) {
  const rows = await db.query(`${JOB_SQL} ORDER BY f.id, j.id`, [organizationId]);
  return rows.filter((r) => r.manuscript_id);
}

/** 会員の契約の求人（ほかの契約の求人は返さない） */
export async function findMemberJob(db, organizationId, jobPostingId) {
  const id = Number(jobPostingId);
  if (!Number.isInteger(id)) return null;
  const [row] = await db.query(`${JOB_SQL} AND j.id = $2`, [organizationId, id]);
  return row?.manuscript_id ? row : null;
}

/**
 * 改善案の依頼を記録する（頭脳はこのあと runRevision で動かす）。
 * @returns {Promise<{ revision?: object, job?: object, error?: 'notFound' | 'busy' | 'limit' }>}
 */
export async function startRevision(db, { organizationId, jobPostingId, fieldKey, reason, userId, dailyLimit = DEFAULT_DAILY_LIMIT, monthlyLimit = DEFAULT_MONTHLY_LIMIT }) {
  if (!REVISABLE.includes(fieldKey) || !REASONS[reason]) return { error: 'notFound' };
  const job = await findMemberJob(db, organizationId, jobPostingId);
  if (!job) return { error: 'notFound' };
  // バッチの期限（24時間）を過ぎても動いたままのものは失敗にして、もう一度頼めるようにする
  await db.query(
    `UPDATE revision_requests SET status = 'failed', error = '時間切れ'
      WHERE status = 'proposing' AND created_at < now() - interval '25 hours'`,
  );
  const [{ today, month }] = await db.query(
    `SELECT count(*) FILTER (WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo'))::int AS today,
            count(*)::int AS month
       FROM revision_requests
      WHERE organization_id = $1 AND status <> 'failed' AND origin = 'member'
        AND created_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')`,
    [organizationId],
  );
  if (month >= monthlyLimit) return { error: 'monthlyLimit' };
  if (today >= dailyLimit) return { error: 'limit' };
  try {
    const [revision] = await db.query(
      `INSERT INTO revision_requests (organization_id, job_posting_id, base_manuscript_id, field_key, reason, requested_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [organizationId, job.id, job.manuscript_id, fieldKey, reason, userId],
    );
    return { revision, job };
  } catch (err) {
    if (/duplicate key|unique/i.test(String(err.message))) return { error: 'busy' };
    throw err;
  }
}

/**
 * 仕組みからの改善案を記録する（週次の効果不良・毎月の見直し）。会員の依頼の上限には数えない。
 * 同じ求人の同じ項目の案をつくっている最中なら、つくらない（busy）
 */
export async function startSystemRevision(db, { organizationId, jobPostingId, fieldKey, origin, context = null, monthlyRunId = null }) {
  if (!REVISABLE.includes(fieldKey) || !SYSTEM_REASONS[origin]) return { error: 'notFound' };
  const job = await findMemberJob(db, organizationId, jobPostingId);
  if (!job) return { error: 'notFound' };
  try {
    const [revision] = await db.query(
      `INSERT INTO revision_requests (organization_id, job_posting_id, base_manuscript_id, field_key, reason, requested_by, origin, context, monthly_run_id)
       VALUES ($1, $2, $3, $4, $5, 'system', $5, $6, $7) RETURNING *`,
      [organizationId, job.id, job.manuscript_id, fieldKey, origin, context, monthlyRunId],
    );
    return { revision, job };
  } catch (err) {
    if (/duplicate key|unique/i.test(String(err.message))) return { error: 'busy' };
    throw err;
  }
}

/** 契約の登録者（友だち追加中の人）のLINEのユーザーID */
export async function memberUserIds(db, organizationId) {
  const rows = await db.query(
    'SELECT line_user_id FROM line_users WHERE organization_id = $1 AND unfollowed_at IS NULL ORDER BY created_at',
    [organizationId],
  );
  return rows.map((r) => r.line_user_id);
}

/** 決まりに合う案だけ残す（作った声・同じタイトル・崩れたHTMLなどは落とす） */
export function keepValidOptions(options, baseFields, fieldKey, input) {
  return options
    .filter((o) => o && o.trim())
    .filter((o) => !checkManuscript({ ...baseFields, [fieldKey]: o }, input).issues.some((i) => i.field === fieldKey))
    .slice(0, 3);
}

/** 改善案づくりをバッチに出す（すぐ終わる）。出せなければ失敗にする */
async function createRevisionBatch(db, rev, { env, fetchImpl, sleep, effort }) {
  const base = await getManuscript(db, rev.base_manuscript_id);
  const input = await buildManuscriptInput(db, rev.job_posting_id);
  if (!base || !input) throw new Error('原稿が見つかりません');
  return createBatch({
    apiKey: env.ANTHROPIC_API_KEY,
    requests: [{ customId: `rev-${rev.id}`, params: revisionParams(base.fields, rev.field_key, { reason: reasonLabel(rev.reason), input, env, effort, context: rev.context ?? '' }) }],
    fetchImpl,
    sleep,
  });
}

export async function submitRevision(db, revisionId, { env = {}, fetchImpl = fetch, sleep } = {}) {
  const [rev] = await db.query("SELECT * FROM revision_requests WHERE id = $1 AND status = 'proposing'", [revisionId]);
  if (!rev) return null;
  try {
    const batch = await createRevisionBatch(db, rev, { env, fetchImpl, sleep });
    await db.query('UPDATE revision_requests SET batch_id = $2 WHERE id = $1', [rev.id, batch.id]);
    return batch.id;
  } catch (err) {
    await db.query(
      "UPDATE revision_requests SET status = 'failed', error = $2 WHERE id = $1 AND status = 'proposing'",
      [rev.id, String(err?.message ?? err).slice(0, 1000)],
    );
    throw err;
  }
}

/**
 * バッチの結果（1件）から案を取り出し、決まりに合うものを送る。push(userId, messages)
 * 会員の依頼 → 依頼した人へ。週次の効果不良 → 契約の登録者全員へ。毎月の見直し → 送らない（月報・新着の案内と同じ配信で送る）
 */
export async function finishRevision(db, rev, result, { push = null, log = console.error, env = {}, fetchImpl = fetch, sleep } = {}) {
  const origin = rev.origin ?? 'member';
  const send = async (messages, { failure = false } = {}) => {
    if (!push || origin === 'monthly' || (failure && origin !== 'member')) return;
    const to = origin === 'weekly' ? await memberUserIds(db, rev.organization_id) : [rev.requested_by];
    await Promise.all(to.map((u) => push(u, messages).catch(log)));
  };
  try {
    const r = result?.result;
    if (r?.type !== 'succeeded') throw new Error(resultError(r));
    let res;
    try {
      res = messageResult(r.message);
    } catch (err) {
      // 最大品質で上限に届いて切れたら、1段下げて1回だけつくり直す
      const fallback = creativeFallbackEffort(env);
      if (err?.type === 'truncated' && fallback && !rev.effort) {
        try {
          const batch = await createRevisionBatch(db, rev, { env, fetchImpl, sleep, effort: fallback });
          const rows = await db.query(
            "UPDATE revision_requests SET batch_id = $2, effort = $3, checked_at = NULL WHERE id = $1 AND status = 'proposing' RETURNING id",
            [rev.id, batch.id, fallback],
          );
          if (rows.length) return 'resubmitted';
        } catch (e) {
          log(e);
        }
      }
      throw err;
    }
    const base = await getManuscript(db, rev.base_manuscript_id);
    const input = await buildManuscriptInput(db, rev.job_posting_id);
    if (!base || !input) throw new Error('原稿が見つかりません');
    const options = keepValidOptions(parseRevisionOptions(res.text, rev.field_key), base.fields, rev.field_key, input);
    if (!options.length) throw new Error('決まりに合う案ができませんでした');
    const [updated] = await db.query(
      `UPDATE revision_requests SET status = 'proposed', options = $2::jsonb, usage = $3::jsonb, insight = $4, proposed_at = now()
        WHERE id = $1 AND status = 'proposing' RETURNING *`,
      [rev.id, JSON.stringify(options), JSON.stringify(res.usage ?? {}), rev.context ? parseRevisionInsight(res.text) : null],
    );
    if (!updated) return 'skipped';
    const label = jobLabel({ facility_name: input.facilityName, job_type: input.jobType, employment_type: input.employmentType });
    await send(proposalMessages(updated, label));
    return 'proposed';
  } catch (err) {
    log(err);
    const rows = await db.query(
      "UPDATE revision_requests SET status = 'failed', error = $2 WHERE id = $1 AND status = 'proposing' RETURNING id",
      [rev.id, String(err?.message ?? err).slice(0, 1000)],
    );
    if (rows.length) await send([text(REVISION_TEXTS.failed)], { failure: true });
    return 'failed';
  }
}

/** 案を選んだあとの［反映する］。最初の1回だけ受け付ける */
export async function chooseRevision(db, { revisionId, index, organizationId, userId }) {
  const i = Number(index);
  const id = Number(revisionId);
  if (!Number.isInteger(i) || !Number.isInteger(id) || i < 0) return { error: 'expired' };
  const [rev] = await db.query(
    `UPDATE revision_requests
        SET status = 'queued', chosen_index = $3, chosen_text = options->>($3::int), chosen_by = $4, chosen_at = now()
      WHERE id = $1 AND organization_id = $2 AND status = 'proposed'
        AND jsonb_array_length(options) > $3 AND proposed_at > now() - make_interval(days => $5)
      RETURNING *`,
    [id, organizationId, i, userId, PROPOSAL_DAYS],
  );
  if (rev) return { revision: rev };
  const [now] = await db.query('SELECT status FROM revision_requests WHERE id = $1 AND organization_id = $2', [id, organizationId]);
  return { error: now && ['queued', 'applied'].includes(now.status) ? 'already' : 'expired' };
}

export async function cancelRevision(db, { revisionId, organizationId }) {
  const rows = await db.query(
    "UPDATE revision_requests SET status = 'canceled' WHERE id = $1 AND organization_id = $2 AND status = 'proposed' RETURNING id",
    [Number(revisionId), organizationId],
  );
  return rows.length > 0;
}

/** 運営が管理画面に反映したあとの［反映しました］。最新の原稿に、その項目だけ差し替えた版を残す */
export async function markApplied(db, { revisionId, adminId }) {
  const [rev] = await db.query(
    "UPDATE revision_requests SET status = 'applied', applied_at = now(), applied_by = $2 WHERE id = $1 AND status = 'queued' RETURNING *",
    [Number(revisionId), adminId],
  );
  if (!rev) return null;
  // 媒体で原稿を直した日（新着表示の対象から1か月外す）
  await db.query("UPDATE job_postings SET last_edited_at = (now() AT TIME ZONE 'Asia/Tokyo')::date, updated_at = now() WHERE id = $1", [rev.job_posting_id]);
  const [latest] = await db.query('SELECT fields FROM manuscripts WHERE job_posting_id = $1 ORDER BY id DESC LIMIT 1', [rev.job_posting_id]);
  const input = (await buildManuscriptInput(db, rev.job_posting_id)) ?? {};
  const fields = { ...(latest?.fields ?? {}), [rev.field_key]: rev.chosen_text };
  const check = checkManuscript(fields, input);
  const [m] = await db.query(
    `INSERT INTO manuscripts (job_posting_id, fields, issues, needs_confirmation, model, usage)
     VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, '{}'::jsonb) RETURNING id`,
    [rev.job_posting_id, JSON.stringify(fields), JSON.stringify(check.issues), JSON.stringify(check.needsConfirmation), `改善案#${rev.id}`],
  );
  await db.query('UPDATE revision_requests SET result_manuscript_id = $2 WHERE id = $1', [rev.id, m.id]);
  const label = jobLabel({ facility_name: input.facilityName ?? '', job_type: input.jobType ?? '', employment_type: input.employmentType });
  return { ...rev, result_manuscript_id: m.id, jobLabel: label };
}

// ───── メッセージ ─────

export function jobsMessage(jobs, remaining = null) {
  const head = remaining === null ? REVISION_TEXTS.chooseJob : `${REVISION_TEXTS.chooseJob}${REVISION_TEXTS.remaining(remaining)}`;
  return quick(head, jobs.map((j) => pb(jobLabel(j), `m=job&j=${j.id}`)));
}

/** 今月（日本時間）の会員からの見直しの依頼の回数（つくれなかったものは数えない） */
export async function memberRevisionsUsed(db, organizationId) {
  const [{ n }] = await db.query(
    `SELECT count(*)::int AS n FROM revision_requests
      WHERE organization_id = $1 AND status <> 'failed' AND origin = 'member'
        AND created_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')`,
    [organizationId],
  );
  return n;
}

export const monthlyLimitOf = (env = {}) => Number(env.REVISION_MONTHLY_LIMIT) || DEFAULT_MONTHLY_LIMIT;

/**
 * 仕組みからの改善案をつくらない理由（なければ null）：
 * unanswered＝前にお送りした案（週次・毎月）に、まだ返事がない（3週間以内）／recent＝直してから2週間たっていない（効果を見る）
 */
export async function systemProposalBlock(db, jobPostingId) {
  const [row] = await db.query(
    `SELECT
       EXISTS (SELECT 1 FROM revision_requests q WHERE q.job_posting_id = $1 AND q.origin IN ('weekly', 'monthly')
                 AND q.status = 'proposed' AND q.created_at > now() - interval '21 days') AS unanswered,
       EXISTS (SELECT 1 FROM job_postings j WHERE j.id = $1
                 AND j.last_edited_at > (now() AT TIME ZONE 'Asia/Tokyo')::date - 14) AS recent`,
    [Number(jobPostingId)],
  );
  return row.unanswered ? 'unanswered' : row.recent ? 'recent' : null;
}

export function fieldsMessage(job) {
  return quick(REVISION_TEXTS.chooseField(jobLabel(job)), REVISABLE.map((k) => pb(fieldLabel(k), `m=fix&j=${job.id}&f=${k}`)));
}

export function reasonsMessage(job, fieldKey) {
  return quick(
    REVISION_TEXTS.chooseReason(jobLabel(job), fieldLabel(fieldKey)),
    Object.entries(REASONS).map(([k, label]) => pb(label, `m=why&j=${job.id}&f=${fieldKey}&r=${k}`)),
  );
}

/** 案を見せる文（訴求文はHTMLなので、見た目の文字だけにする） */
export const optionPreview = (fieldKey, option) => {
  const t = fieldKey === 'appeal' ? visibleText(option).replace(/\s+\n/g, '\n').trim() : option;
  return t.length > 1800 ? `${t.slice(0, 1800)}…` : t;
};

export function proposalMessages(rev, label, { all = false } = {}) {
  const options = rev.options ?? [];
  const bubble = (o, i) => ({
    type: 'bubble',
    size: 'mega',
    header: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: `案${i + 1}`, weight: 'bold', color: '#06C755' }] },
    body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: optionPreview(rev.field_key, o), wrap: true, size: 'sm' }] },
    footer: {
      type: 'box',
      layout: 'vertical',
      contents: [{ type: 'button', style: 'primary', color: '#06C755', action: pb('この案にする', `m=pick&r=${rev.id}&i=${i}`, `案${i + 1}にする`) }],
    },
  });
  const head =
    rev.origin === 'weekly' && !all
      ? REVISION_TEXTS.weeklyReady(label, fieldLabel(rev.field_key), options.length)
      : REVISION_TEXTS.ready(label, fieldLabel(rev.field_key), options.length);
  return [
    text(rev.insight ? `${head}\n\n（見立て）\n${rev.insight}` : head),
    { type: 'flex', altText: `改善案が${options.length}つできました`, contents: { type: 'carousel', contents: options.map(bubble) } },
  ];
}

export function confirmMessage(rev, index, label) {
  return {
    type: 'template',
    altText: '反映の確認',
    template: {
      type: 'buttons',
      text: REVISION_TEXTS.confirm(Number(index) + 1, short(label, 60), fieldLabel(rev.field_key)).slice(0, 160),
      actions: [pb('反映する', `m=apply&r=${rev.id}&i=${index}`), pb('やめる', `m=cancel&r=${rev.id}`)],
    },
  };
}

/** 運営への反映のお願い（貼る文はそのままコピーできるよう、別のメッセージにする） */
export function adminNoticeMessages(rev, { organizationName, label, requester }) {
  return [
    text(`【反映のお願い】依頼#${rev.id}\n${organizationName}／${label}\n項目：${fieldLabel(rev.field_key)}（理由：${reasonLabel(rev.reason)}）\n依頼：${requester ?? '会員'}さん${rev.origin && rev.origin !== 'member' ? '（仕組みからの改善案を選択）' : ''}\n次のメッセージを、ジョブメドレーの管理画面の「${fieldLabel(rev.field_key)}」に貼ってください。`),
    text(rev.chosen_text),
    {
      type: 'template',
      altText: '反映したら押してください',
      template: { type: 'buttons', text: '管理画面に反映したら押してください。会員にお知らせします。', actions: [pb('反映しました', `m=applied&r=${rev.id}`)] },
    },
  ];
}

// ───── LINEのボタンからの入口（lib/handler.js から呼ぶ） ─────

const adminIds = (env) => (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);

/**
 * 会員の［ジョブメドレー管理］まわりのボタン。
 * @param {string} action jobmedley | job | fix | why | pick | more | apply | cancel
 * @param {URLSearchParams} params
 */
export async function jobmedleyAction(action, params, member, userId, ctx) {
  if (member.organization_status === 'paused') return [text(REVISION_TEXTS.paused)];
  const orgId = member.organization_id;
  switch (action) {
    case 'jobmedley': {
      const jobs = await listMemberJobs(ctx.db, orgId);
      if (!jobs.length) return [text(REVISION_TEXTS.noJobs)];
      const limit = monthlyLimitOf(ctx.env);
      const left = Math.max(0, limit - (await memberRevisionsUsed(ctx.db, orgId)));
      return [left ? jobsMessage(jobs, left) : text(REVISION_TEXTS.monthlyLimit(limit))];
    }
    case 'job': {
      const job = await findMemberJob(ctx.db, orgId, params.get('j'));
      return [job ? fieldsMessage(job) : text(REVISION_TEXTS.notFound)];
    }
    case 'fix': {
      const job = await findMemberJob(ctx.db, orgId, params.get('j'));
      const f = params.get('f');
      if (!job || !REVISABLE.includes(f)) return [text(REVISION_TEXTS.notFound)];
      return [reasonsMessage(job, f)];
    }
    case 'why': {
      const limit = Number(ctx.env.REVISION_DAILY_LIMIT) || DEFAULT_DAILY_LIMIT;
      const monthly = monthlyLimitOf(ctx.env);
      // 同じ求人・同じ項目・同じ理由で、7日以内につくった案がまだ選べるなら、それを見せる（費用をかけない）。［新しい案を頼む］なら n=1
      if (params.get('n') !== '1') {
        const [recent] = await ctx.db.query(
          `SELECT * FROM revision_requests
            WHERE organization_id = $1 AND job_posting_id = $2 AND field_key = $3 AND reason = $4 AND origin = 'member'
              AND status = 'proposed' AND created_at > now() - interval '7 days' AND jsonb_array_length(options) > 0
            ORDER BY id DESC LIMIT 1`,
          [orgId, Number(params.get('j')), params.get('f'), params.get('r')],
        );
        const job = recent ? await findMemberJob(ctx.db, orgId, recent.job_posting_id) : null;
        if (recent && job) {
          const left = Math.max(0, monthly - (await memberRevisionsUsed(ctx.db, orgId)));
          const again = left
            ? [{ type: 'template', altText: '新しい案を頼む', template: { type: 'buttons', text: REVISION_TEXTS.reuseNew(left), actions: [pb('新しい案を頼む', `m=why&j=${job.id}&f=${recent.field_key}&r=${recent.reason}&n=1`)] } }]
            : [];
          return [text(REVISION_TEXTS.reuse), ...proposalMessages(recent, jobLabel(job), { all: true }), ...again];
        }
      }
      const r = await startRevision(ctx.db, { organizationId: orgId, jobPostingId: params.get('j'), fieldKey: params.get('f'), reason: params.get('r'), userId, dailyLimit: limit, monthlyLimit: monthly });
      if (r.error === 'busy') return [text(REVISION_TEXTS.busy)];
      if (r.error === 'limit') return [text(REVISION_TEXTS.limit(limit))];
      if (r.error === 'monthlyLimit') return [text(REVISION_TEXTS.monthlyLimit(monthly))];
      if (r.error) return [text(REVISION_TEXTS.notFound)];
      try {
        await submitRevision(ctx.db, r.revision.id, { env: ctx.env, fetchImpl: ctx.fetch, sleep: ctx.sleep });
      } catch (err) {
        ctx.log(err);
        return [text(REVISION_TEXTS.failed)];
      }
      const left = Math.max(0, monthly - (await memberRevisionsUsed(ctx.db, orgId)));
      return [text(`${REVISION_TEXTS.started}${REVISION_TEXTS.remaining(left)}`)];
    }
    case 'pick': {
      const [rev] = await ctx.db.query("SELECT * FROM revision_requests WHERE id = $1 AND organization_id = $2", [Number(params.get('r')), orgId]);
      const i = Number(params.get('i'));
      if (!rev || rev.status !== 'proposed' || !(i >= 0 && i < (rev.options ?? []).length)) {
        return [text(rev && ['queued', 'applied'].includes(rev.status) ? REVISION_TEXTS.alreadyAccepted : REVISION_TEXTS.expired)];
      }
      const job = await findMemberJob(ctx.db, orgId, rev.job_posting_id);
      return [confirmMessage(rev, i, job ? jobLabel(job) : '求人')];
    }
    case 'more': {
      // 毎月の見直し案の［ほかの案も見る］：その改善案の案をすべて見せる
      const [rev] = await ctx.db.query('SELECT * FROM revision_requests WHERE id = $1 AND organization_id = $2', [Number(params.get('r')), orgId]);
      if (!rev || rev.status !== 'proposed' || !(rev.options ?? []).length) {
        return [text(rev && ['queued', 'applied'].includes(rev.status) ? REVISION_TEXTS.alreadyAccepted : REVISION_TEXTS.expired)];
      }
      const job = await findMemberJob(ctx.db, orgId, rev.job_posting_id);
      return proposalMessages(rev, job ? jobLabel(job) : '求人', { all: true });
    }
    case 'apply': {
      const r = await chooseRevision(ctx.db, { revisionId: params.get('r'), index: params.get('i'), organizationId: orgId, userId });
      if (r.error === 'already') return [text(REVISION_TEXTS.alreadyAccepted)];
      if (r.error) return [text(REVISION_TEXTS.expired)];
      const job = await findMemberJob(ctx.db, orgId, r.revision.job_posting_id);
      const notice = adminNoticeMessages(r.revision, { organizationName: member.organization_name, label: job ? jobLabel(job) : '求人', requester: member.display_name });
      await Promise.all(adminIds(ctx.env).map((id) => ctx.line.push(id, notice).catch(ctx.log)));
      return [text(REVISION_TEXTS.accepted)];
    }
    case 'cancel':
      return [text((await cancelRevision(ctx.db, { revisionId: params.get('r'), organizationId: orgId })) ? REVISION_TEXTS.canceled : REVISION_TEXTS.expired)];
    default:
      return null;
  }
}

/** 運営の［反映しました］ */
export async function adminAppliedAction(params, adminId, ctx) {
  const id = Number(params.get('r'));
  const rev = await markApplied(ctx.db, { revisionId: id, adminId });
  if (!rev) return [text(REVISION_TEXTS.adminAlready(id))];
  const done = [text(REVISION_TEXTS.applied(rev.jobLabel, fieldLabel(rev.field_key)))];
  const to = [...new Set([rev.requested_by, rev.chosen_by].filter((u) => u && u !== 'system'))];
  await Promise.all(to.map((u) => ctx.line.push(u, done).catch(ctx.log)));
  return [text(REVISION_TEXTS.adminApplied(id))];
}

export const JOBMEDLEY_ACTIONS = ['jobmedley', 'job', 'fix', 'why', 'pick', 'more', 'apply', 'cancel'];
