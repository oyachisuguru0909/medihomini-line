// 改善案（項目ごとの案）を選んで反映する流れと、見直しの回数の数え方。
// - 会員の依頼（lib/requests.js）：1回の依頼で、1つの求人の原稿・スカウトの作戦・送る相手をまとめて頼める。案は項目ごとに1行（revision_requests）
// - 仕組みからの改善案（週次レポートの効果不良＝weekly、毎月の見直し＝monthly）も、同じ流れで選んで反映する
// 選ぶ → 確認 → 反映待ち → 運営が管理画面に反映して［反映しました］→ 会員に知らせる（実行システム（VPS）ができるまでは運営が反映）。
// 確認ボタンは最初の1回だけ有効（担当者が何人いても二重に動かない）。
// 見直しの回数（月4回。環境変数 REVISION_MONTHLY_LIMIT）：会員の依頼は1回で1回（つくれなかった依頼・案にする内容がなく担当へ回した依頼は数えない）。
// 仕組みからの改善案は、会員が選んで反映したときに1回。
import { FIELDS, REVISABLE, checkManuscript, revisionParams, parseRevisionOptions, parseRevisionInsight, visibleText } from './brain/manuscript.js';
import { buildManuscriptInput } from './karte.js';
import { getManuscript, resultError } from './brain/jobs.js';
import { createBatch, messageResult } from './brain/claude.js';
import { creativeFallbackEffort } from './brain/models.js';

export { REVISABLE };

/** スカウトの作戦と送る相手（会員の依頼からできる案。原稿の項目ではない） */
export const SCOUT_KEY = 'scout';
export const ITEM_LABELS = { [SCOUT_KEY]: 'スカウトの作戦と送る相手' };
export const fieldLabel = (key) => FIELDS.find((f) => f.key === key)?.label ?? ITEM_LABELS[key] ?? key;

/** 会員の依頼の理由（request）。more〜differ は、ボタンで理由を選んでいたころの依頼 */
export const REASONS = {
  request: 'ご依頼',
  more: '応募を増やしたい',
  season: '時期に合わせたい',
  readable: '読みやすくしたい',
  differ: 'ほかの求人と差をつけたい',
};

/** 仕組みからの改善案の理由（つくるときは数えず、会員が選んで反映したときに1回と数える） */
export const SYSTEM_REASONS = {
  weekly: '効果不良の見直し',
  monthly: '毎月の見直し（時期と数字をふまえて）',
};
export const reasonLabel = (r) => REASONS[r] ?? SYSTEM_REASONS[r] ?? r;
const isSystem = (rev) => rev.origin === 'weekly' || rev.origin === 'monthly';

// 見直しの回数は月4回まで（1回の依頼に、まとめて書ける。AIの費用を抑えるため。環境変数 REVISION_MONTHLY_LIMIT で変えられる）。
// 1日の依頼の上限（REVISION_DAILY_LIMIT）は、担当へ回した依頼も数える（数えない依頼の出しすぎを防ぐ）
export const DEFAULT_DAILY_LIMIT = 4;
export const DEFAULT_MONTHLY_LIMIT = 4;
export const PROPOSAL_DAYS = 7;

export const REVISION_TEXTS = {
  limit: (n) => `今日の依頼は${n}回までです。明日またお試しください。`,
  monthlyLimit: (n) => `今月の見直しの依頼は${n}回までのため、受け付けられません。来月1日からまた頼めます。\n（毎週・毎月の改善案を選んで反映したときも、1回と数えます）`,
  limitPick: (n) => `今月の見直しの回数（${n}回）を使い切っているため、この案は選べません。来月1日からまた頼めます。`,
  remaining: (k) => `（今月はあと${k}回頼めます）`,
  notFound: 'この求人は見つかりませんでした。メニューの［ジョブメドレー管理］から選び直してください。',
  paused: 'お支払いが確認できないため、原稿の見直しを止めています。［契約・担当者］→［カードの変更］から手続きしてください。',
  ready: (job, field, n) => `「${job}」の${field}の改善案が${n}つできました。使いたい案の［この案にする］を押してください。`,
  failed: '改善案をつくれませんでした。少し時間をおいて、もう一度お試しください。',
  confirm: (n, job, field) => `案${n}で「${job}」の${field}を反映します。よろしいですか？`,
  confirmCount: (n, job, field, left) => `案${n}で「${job}」の${field}を反映します。今月の見直しの回数を1回使います（残り${left}回→${left - 1}回）。よろしいですか？`,
  confirmScout: (job) => `「${job}」のスカウトの作戦と送る相手を、この内容に変えます。よろしいですか？`,
  accepted: '受け付けました。ジョブメドレーに反映したらお知らせします。',
  acceptedScout: '受け付けました。変えたらお知らせします。',
  alreadyAccepted: 'この改善案はすでに受け付けています。',
  expired: 'この改善案は使えなくなりました。もう一度［ジョブメドレー管理］から依頼してください。',
  canceled: 'やめました。また必要なときに［ジョブメドレー管理］から依頼してください。',
  applied: (job, field) => `ジョブメドレーの原稿に反映しました（${job}・${field}）。`,
  appliedScout: (job) => `スカウトの作戦と送る相手を変えました（${job}）。次に送るスカウトから使います。`,
  weeklyReady: (job, field, n) => `【改善案】${job}\n「${field}」の改善案を${n}つつくりました。使いたい案の［この案にする］を押してください（選んで反映すると、今月の見直しの回数を1回使います）。`,
  adminApplied: (id) => `反映済みにして、会員にお知らせしました（依頼#${id}）。`,
  adminAlready: (id) => `依頼#${id}はすでに反映済みか、受け付け前です。`,
};

const text = (t) => ({ type: 'text', text: t });
export const short = (s, n = 20) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const pb = (label, data, displayText = label) => ({ type: 'postback', label: short(label), data, displayText: displayText.slice(0, 300) });
export const quick = (body, actions) => ({ type: 'text', text: body, quickReply: { items: actions.slice(0, 13).map((action) => ({ type: 'action', action })) } });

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
 * 仕組みからの改善案を記録する（週次の効果不良・毎月の見直し）。つくるときは見直しの回数に数えない（会員が選んで反映したときに1回）。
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
  const input = (await buildManuscriptInput(db, rev.job_posting_id)) ?? {};
  const label = jobLabel({ facility_name: input.facilityName ?? '', job_type: input.jobType ?? '', employment_type: input.employmentType });
  // スカウトの作戦と送る相手は、求人のスカウトの欄（カルテ）に入れる。原稿は変わらないので、新着表示の判断には使わない
  if (rev.field_key === SCOUT_KEY) {
    await db.query('UPDATE job_postings SET scout_plan = $2, updated_at = now() WHERE id = $1', [rev.job_posting_id, rev.chosen_text]);
    // 会員の最新の指示を優先して、その求人の毎月の作戦は外す（lib/strategy.js。次の月にまた新しい欄をもとにつくる）
    await db.query("UPDATE scout_strategies SET status = 'dropped' WHERE job_posting_id = $1 AND status IN ('proposing', 'proposed', 'adopted')", [rev.job_posting_id]);
    return { ...rev, jobLabel: label };
  }
  // 媒体で原稿を直した日（新着表示の対象から1か月外す）
  await db.query("UPDATE job_postings SET last_edited_at = (now() AT TIME ZONE 'Asia/Tokyo')::date, updated_at = now() WHERE id = $1", [rev.job_posting_id]);
  const [latest] = await db.query('SELECT fields FROM manuscripts WHERE job_posting_id = $1 ORDER BY id DESC LIMIT 1', [rev.job_posting_id]);
  const fields = { ...(latest?.fields ?? {}), [rev.field_key]: rev.chosen_text };
  const check = checkManuscript(fields, input);
  const [m] = await db.query(
    `INSERT INTO manuscripts (job_posting_id, fields, issues, needs_confirmation, model, usage)
     VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, '{}'::jsonb) RETURNING id`,
    [rev.job_posting_id, JSON.stringify(fields), JSON.stringify(check.issues), JSON.stringify(check.needsConfirmation), `改善案#${rev.id}`],
  );
  await db.query('UPDATE revision_requests SET result_manuscript_id = $2 WHERE id = $1', [rev.id, m.id]);
  return { ...rev, result_manuscript_id: m.id, jobLabel: label };
}

// ───── メッセージ ─────

const MONTH_START = "(date_trunc('month', now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')";

/**
 * 今月（日本時間）の見直しの回数。
 * 会員の依頼（案をつくっている・案を送った）＋ ボタンで項目を選んでいたころの依頼 ＋ 仕組みからの改善案で会員が選んで反映したもの。
 * つくれなかった依頼・案にする内容がなく担当へ回した依頼は数えない
 */
export async function memberRevisionsUsed(db, organizationId) {
  const [{ n }] = await db.query(
    `SELECT (
       (SELECT count(*) FROM member_requests
         WHERE organization_id = $1 AND status IN ('working', 'done') AND created_at >= ${MONTH_START})
     + (SELECT count(*) FROM revision_requests
         WHERE organization_id = $1 AND origin = 'member' AND member_request_id IS NULL AND status <> 'failed' AND created_at >= ${MONTH_START})
     + (SELECT count(*) FROM revision_requests
         WHERE organization_id = $1 AND origin IN ('weekly', 'monthly') AND status IN ('queued', 'applied') AND chosen_at >= ${MONTH_START})
     )::int AS n`,
    [organizationId],
  );
  return Number(n);
}

export const monthlyLimitOf = (env = {}) => Number(env.REVISION_MONTHLY_LIMIT) || DEFAULT_MONTHLY_LIMIT;

/** 今月の見直しの残りの回数 */
export async function revisionsLeft(db, organizationId, env = {}) {
  return Math.max(0, monthlyLimitOf(env) - (await memberRevisionsUsed(db, organizationId)));
}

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

/** 案を見せる文（訴求文はHTMLなので、見た目の文字だけにする） */
export const optionPreview = (fieldKey, option) => {
  const t = fieldKey === 'appeal' ? visibleText(option).replace(/\s+\n/g, '\n').trim() : option;
  return t.length > 1800 ? `${t.slice(0, 1800)}…` : t;
};

/**
 * 案のカルーセル（案ごとに1枚）。named＝見出しに項目の名前も入れる（依頼の案のように、いくつもの項目を続けて送るとき）
 */
export function optionsCarousel(rev, { named = false } = {}) {
  const options = rev.options ?? [];
  const scout = rev.field_key === SCOUT_KEY;
  const head = (i) => (scout ? fieldLabel(rev.field_key) : named ? `${fieldLabel(rev.field_key)}｜案${i + 1}` : `案${i + 1}`);
  const bubble = (o, i) => ({
    type: 'bubble',
    size: 'mega',
    header: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: head(i), weight: 'bold', color: '#06C755', wrap: true }] },
    body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: optionPreview(rev.field_key, o), wrap: true, size: 'sm' }] },
    footer: {
      type: 'box',
      layout: 'vertical',
      contents: [
        {
          type: 'button',
          style: 'primary',
          color: '#06C755',
          action: scout ? pb('この内容にする', `m=pick&r=${rev.id}&i=${i}`) : pb('この案にする', `m=pick&r=${rev.id}&i=${i}`, `${named ? `${fieldLabel(rev.field_key)}の` : ''}案${i + 1}にする`),
        },
      ],
    },
  });
  const alt = scout ? `${fieldLabel(rev.field_key)}の案` : `${fieldLabel(rev.field_key)}の改善案（${options.length}つ）`;
  return { type: 'flex', altText: alt, contents: { type: 'carousel', contents: options.map(bubble) } };
}

export function proposalMessages(rev, label, { all = false } = {}) {
  const options = rev.options ?? [];
  const head =
    rev.origin === 'weekly' && !all
      ? REVISION_TEXTS.weeklyReady(label, fieldLabel(rev.field_key), options.length)
      : REVISION_TEXTS.ready(label, fieldLabel(rev.field_key), options.length);
  return [text(rev.insight ? `${head}\n\n（見立て）\n${rev.insight}` : head), optionsCarousel(rev)];
}

/** 反映の確認。仕組みからの改善案は、選ぶと回数を使うことを残りの回数（left）と一緒に出す */
export function confirmMessage(rev, index, label, { left = null } = {}) {
  const job = short(label, 60);
  const n = Number(index) + 1;
  const body =
    rev.field_key === SCOUT_KEY
      ? REVISION_TEXTS.confirmScout(job)
      : left !== null
        ? REVISION_TEXTS.confirmCount(n, job, fieldLabel(rev.field_key), left)
        : REVISION_TEXTS.confirm(n, job, fieldLabel(rev.field_key));
  return {
    type: 'template',
    altText: '反映の確認',
    template: {
      type: 'buttons',
      text: body.slice(0, 160),
      actions: [pb('反映する', `m=apply&r=${rev.id}&i=${index}`), pb('やめる', `m=cancel&r=${rev.id}`)],
    },
  };
}

/** 運営への反映のお願い（貼る文はそのままコピーできるよう、別のメッセージにする） */
export function adminNoticeMessages(rev, { organizationName, label, requester }) {
  const who = `依頼：${requester ?? '会員'}さん${rev.origin && rev.origin !== 'member' ? '（仕組みからの改善案を選択）' : ''}`;
  if (rev.field_key === SCOUT_KEY) {
    return [
      text(`【変更のお願い】依頼#${rev.id}\n${organizationName}／${label}\n項目：${fieldLabel(rev.field_key)}\n${who}\n次の内容で、スカウトの作戦と送る相手を変えてください。［反映しました］を押すと、カルテのスカウトの欄にも入ります。`),
      text(rev.chosen_text),
      {
        type: 'template',
        altText: '変えたら押してください',
        template: { type: 'buttons', text: '変えたら押してください。会員にお知らせします。', actions: [pb('反映しました', `m=applied&r=${rev.id}`)] },
      },
    ];
  }
  return [
    text(`【反映のお願い】依頼#${rev.id}\n${organizationName}／${label}\n項目：${fieldLabel(rev.field_key)}（理由：${reasonLabel(rev.reason)}）\n${who}\n次のメッセージを、ジョブメドレーの管理画面の「${fieldLabel(rev.field_key)}」に貼ってください。`),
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
const orgRevision = async (db, orgId, id) => (await db.query('SELECT * FROM revision_requests WHERE id = $1 AND organization_id = $2', [Number(id), orgId]))[0] ?? null;

/**
 * 案を選ぶまわりのボタン（依頼の入口は lib/requests.js）。
 * @param {string} action pick | more | apply | cancel
 * @param {URLSearchParams} params
 */
export async function jobmedleyAction(action, params, member, userId, ctx) {
  if (member.organization_status === 'paused') return [text(REVISION_TEXTS.paused)];
  const orgId = member.organization_id;
  switch (action) {
    case 'pick': {
      const rev = await orgRevision(ctx.db, orgId, params.get('r'));
      const i = Number(params.get('i'));
      if (!rev || rev.status !== 'proposed' || !(i >= 0 && i < (rev.options ?? []).length)) {
        return [text(rev && ['queued', 'applied'].includes(rev.status) ? REVISION_TEXTS.alreadyAccepted : REVISION_TEXTS.expired)];
      }
      // 仕組みからの改善案は、選んで反映すると回数を使う（使い切っていたら選べない）
      let left = null;
      if (isSystem(rev)) {
        left = await revisionsLeft(ctx.db, orgId, ctx.env);
        if (!left) return [text(REVISION_TEXTS.limitPick(monthlyLimitOf(ctx.env)))];
      }
      const job = await findMemberJob(ctx.db, orgId, rev.job_posting_id);
      return [confirmMessage(rev, i, job ? jobLabel(job) : '求人', { left })];
    }
    case 'more': {
      // 毎月の見直し案などの［ほかの案も見る］：その改善案の案をすべて見せる
      const rev = await orgRevision(ctx.db, orgId, params.get('r'));
      if (!rev || rev.status !== 'proposed' || !(rev.options ?? []).length) {
        return [text(rev && ['queued', 'applied'].includes(rev.status) ? REVISION_TEXTS.alreadyAccepted : REVISION_TEXTS.expired)];
      }
      const job = await findMemberJob(ctx.db, orgId, rev.job_posting_id);
      return proposalMessages(rev, job ? jobLabel(job) : '求人', { all: true });
    }
    case 'apply': {
      const rev = await orgRevision(ctx.db, orgId, params.get('r'));
      if (rev && isSystem(rev) && rev.status === 'proposed' && !(await revisionsLeft(ctx.db, orgId, ctx.env))) {
        return [text(REVISION_TEXTS.limitPick(monthlyLimitOf(ctx.env)))];
      }
      const r = await chooseRevision(ctx.db, { revisionId: params.get('r'), index: params.get('i'), organizationId: orgId, userId });
      if (r.error === 'already') return [text(REVISION_TEXTS.alreadyAccepted)];
      if (r.error) return [text(REVISION_TEXTS.expired)];
      const job = await findMemberJob(ctx.db, orgId, r.revision.job_posting_id);
      const notice = adminNoticeMessages(r.revision, { organizationName: member.organization_name, label: job ? jobLabel(job) : '求人', requester: member.display_name });
      await Promise.all(adminIds(ctx.env).map((id) => ctx.line.push(id, notice).catch(ctx.log)));
      return [text(r.revision.field_key === SCOUT_KEY ? REVISION_TEXTS.acceptedScout : REVISION_TEXTS.accepted)];
    }
    case 'cancel':
      return [text((await cancelRevision(ctx.db, { revisionId: params.get('r'), organizationId: orgId })) ? REVISION_TEXTS.canceled : REVISION_TEXTS.expired)];
    default:
      return null;
  }
}

/** 反映済みにして、依頼した人と選んだ人に知らせる（LINEの［反映しました］とカルテのページの「運営のやること」から）。済んでいれば null */
export async function completeRevision(db, { revisionId, adminId, push = null, log = console.error }) {
  const rev = await markApplied(db, { revisionId: Number(revisionId), adminId });
  if (!rev) return null;
  const done = [text(rev.field_key === SCOUT_KEY ? REVISION_TEXTS.appliedScout(rev.jobLabel) : REVISION_TEXTS.applied(rev.jobLabel, fieldLabel(rev.field_key)))];
  const to = [...new Set([rev.requested_by, rev.chosen_by].filter((u) => u && u !== 'system'))];
  if (push) await Promise.all(to.map((u) => push(u, done).catch(log)));
  return rev;
}

/** 運営の［反映しました］ */
export async function adminAppliedAction(params, adminId, ctx) {
  const id = Number(params.get('r'));
  const rev = await completeRevision(ctx.db, { revisionId: id, adminId, push: ctx.line.push, log: ctx.log });
  return [text(rev ? REVISION_TEXTS.adminApplied(id) : REVISION_TEXTS.adminAlready(id))];
}

export const JOBMEDLEY_ACTIONS = ['pick', 'more', 'apply', 'cancel'];
