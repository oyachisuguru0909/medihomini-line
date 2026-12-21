// 会員の見直しの依頼（リッチメニューの［ジョブメドレー管理］）。1回の依頼＝1つの求人で、原稿・スカウトの作戦・送る相手をまとめて書ける。
// 流れ：求人を選ぶ（求人が1つなら飛ばす）→ 直したいことを送る（何通に分けてもよい。下書きにためる）→［この内容で頼む］
//       （文字を打たないなら［おまかせで見直す］）→ 頭脳が項目ごとに案をつくる（バッチ）→ 依頼した人に送る → 項目ごとに選ぶ（lib/revisions.js）
// 頭脳では直さないこと（給与などの条件の変更・掲載の開始と停止・写真・質問など）は、担当（運営のLINE）に回す。
// 回数：依頼1回で1回（lib/revisions.js の memberRevisionsUsed）。つくれなかった依頼と、案にする内容がなく担当へ回しただけの依頼は数えない。
// 同じ求人・同じ文（おまかせ同士も）の依頼が7日以内にあり、案がまだ選べるなら、前の案を見せて回数を使わない。
import { createHash } from 'node:crypto';
import { requestParams, parseRequestResult } from './brain/manuscript.js';
import { buildManuscriptInput } from './karte.js';
import { getManuscript, resultError } from './brain/jobs.js';
import { createBatch, messageResult } from './brain/claude.js';
import { creativeFallbackEffort } from './brain/models.js';
import { loadMetrics, judgeWeek, metricsContext } from './metrics.js';
import { addDays, lastCompleteWeek } from './weeks.js';
import {
  DEFAULT_DAILY_LIMIT,
  PROPOSAL_DAYS,
  REVISION_TEXTS,
  SCOUT_KEY,
  fieldLabel,
  findMemberJob,
  jobLabel,
  keepValidOptions,
  listMemberJobs,
  monthlyLimitOf,
  optionPreview,
  optionsCarousel,
  pb,
  quick,
  revisionsLeft,
  short,
} from './revisions.js';

const text = (t) => ({ type: 'text', text: t });

/** 下書き（求人を選んでから［この内容で頼む］まで）の有効時間（分）と、1回の依頼の文の長さの上限 */
export const DRAFT_MINUTES = 60;
export const DRAFT_MAX = 2000;
const REUSE_DAYS = 7;

export const REQUEST_TEXTS = {
  noJobs: 'まだ原稿のある求人がありません。初期設計の打ち合わせで原稿をつくると、ここから見直しを頼めるようになります。',
  intro: (left) =>
    `原稿やスカウトを直したいときは、ここから頼めます（今月はあと${left}回）。\n直したいことは、1回にまとめて送ってください。1つの求人の原稿・スカウトで推すこと・スカウトを送る相手を、まとめて1回の依頼として受け付けます。\n\nどの求人ですか？`,
  ask: (job, left) =>
    `「${job}」で直したいことを、まとめて送ってください（今月はあと${left}回頼めます）。\n\n例）\n・タイトルに「未経験OK」を入れたい\n・仕事内容を、もっとやさしい言葉にしたい\n・スカウトは、保育士の資格がある人に送ってほしい\n\n思いつくことは全部、1回の依頼にまとめるのがおすすめです。何通かに分けて送っても、［この内容で頼む］を押すまでは1回の依頼です。\n文字を打たずに頼むなら［おまかせで見直す］を押してください。数字と時期をふまえて、直すところをこちらで選びます。`,
  received: (left) =>
    `受け取りました。\nほかにも直したいことがあれば、続けて送ってください（まとめて1回の依頼になります）。\nこれで全部なら［この内容で頼む］を押してください。今月の見直しの回数を1回使います（残り${left}回→${left - 1}回）。`,
  tooLong: (n) => `1回の依頼は${n}文字までです。ここまでの内容で頼むなら［この内容で頼む］を押してください。`,
  empty: '直したいことを送ってから［この内容で頼む］を押してください。文字を打たずに頼むなら［おまかせで見直す］を押してください。',
  started: (left) => `受け付けました。案をつくっています。できたらこのトークでお知らせします（混み具合により、数分〜1時間ほどかかります）。\n今月はあと${left}回頼めます。`,
  busy: 'この求人のご依頼の案を、いまつくっています。できたらお知らせします。',
  dropped: 'やめました。また必要なときに［ジョブメドレー管理］から頼んでください。',
  expired: '時間がたったため、受け付けが切れました。もう一度［ジョブメドレー管理］から頼んでください。',
  reuse: '先日の同じご依頼の案が、まだ選べます。ここから選んでください（回数は使いません）。',
  reuseNew: (left) => `新しく案をつくることもできます。今月の見直しの回数を1回使います（残り${left}回→${left - 1}回）。`,
  ready: (job) => `「${job}」のご依頼の案ができました。`,
  pickHint: '使いたい案の［この案にする］を押してください。項目ごとに選べます（選ばなかった項目は、いまのままです）。',
  scoutHint: 'スカウトの作戦と送る相手は、内容を確かめて［この内容にする］を押してください。',
  forwarded: (items) => `次のことは、担当が確認してお返事します。\n${items}`,
  forwardedOnly: (job) => `「${job}」のご依頼を受け取りました。原稿やスカウトを直す内容ではなかったため、担当が確認してお返事します（今回の依頼は、回数に数えません）。`,
  failed: '案をつくれませんでした（今回の依頼は、回数に数えません）。少し時間をおいて、もう一度お試しください。',
};

// ───── 下書き ─────

const DRAFT_SQL = `SELECT *, updated_at > now() - make_interval(mins => ${DRAFT_MINUTES}) AS alive,
                          updated_at > now() - interval '1 day' AS recent
                     FROM request_drafts WHERE line_user_id = $1`;

export async function getDraft(db, userId) {
  const [row] = await db.query(DRAFT_SQL, [userId]);
  return row ?? null;
}

export async function clearDraft(db, userId) {
  await db.query('DELETE FROM request_drafts WHERE line_user_id = $1', [userId]);
}

async function startDraft(db, { organizationId, userId, jobId }) {
  await db.query(
    `INSERT INTO request_drafts (line_user_id, organization_id, job_posting_id) VALUES ($1, $2, $3)
     ON CONFLICT (line_user_id) DO UPDATE SET organization_id = EXCLUDED.organization_id, job_posting_id = EXCLUDED.job_posting_id, body = '', updated_at = now()`,
    [userId, organizationId, jobId],
  );
}

/** 依頼の文を同じものか見分けるための鍵（求人＋文。空白の違いは同じとみなす。おまかせは auto） */
export function requestKey(jobId, instruction) {
  const body = instruction ? instruction.normalize('NFKC').replace(/\s+/g, ' ').trim() : '(auto)';
  return createHash('sha256').update(`${jobId}\n${body}`).digest('hex').slice(0, 32);
}

// ───── 依頼を記録して頭脳に出す ─────

/**
 * 依頼を記録する（頭脳には submitMemberRequest で出す）。
 * force：同じ依頼の前の案があっても、新しくつくる（［新しく頼む］）
 * @returns {Promise<{ request?: object, job?: object, reuse?: { request: object, items: object[] }, error?: 'notFound' | 'busy' | 'limit' | 'monthlyLimit' }>}
 */
export async function startMemberRequest(db, { organizationId, jobPostingId, instruction = null, userId, env = {}, force = false }) {
  const job = await findMemberJob(db, organizationId, jobPostingId);
  if (!job) return { error: 'notFound' };
  const body = instruction?.trim() ? instruction.trim().slice(0, DRAFT_MAX) : null;
  const key = requestKey(job.id, body);
  if (!force) {
    const [prev] = await db.query(
      `SELECT * FROM member_requests
        WHERE organization_id = $1 AND request_key = $2 AND status = 'done' AND created_at > now() - make_interval(days => $3)
        ORDER BY id DESC LIMIT 1`,
      [organizationId, key, REUSE_DAYS],
    );
    if (prev) {
      const items = await db.query(
        `SELECT * FROM revision_requests
          WHERE member_request_id = $1 AND status = 'proposed' AND proposed_at > now() - make_interval(days => $2) AND jsonb_array_length(options) > 0
          ORDER BY id`,
        [prev.id, PROPOSAL_DAYS],
      );
      if (items.length) return { reuse: { request: prev, items }, job };
    }
  }
  // バッチの期限（24時間）を過ぎても動いたままのものは失敗にして、もう一度頼めるようにする
  await db.query("UPDATE member_requests SET status = 'failed', error = '時間切れ' WHERE status = 'working' AND created_at < now() - interval '25 hours'");
  if (!(await revisionsLeft(db, organizationId, env))) return { error: 'monthlyLimit' };
  const [{ today }] = await db.query(
    `SELECT count(*)::int AS today FROM member_requests
      WHERE organization_id = $1 AND status <> 'failed'
        AND created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')`,
    [organizationId],
  );
  if (today >= (Number(env.REVISION_DAILY_LIMIT) || DEFAULT_DAILY_LIMIT)) return { error: 'limit' };
  try {
    const [request] = await db.query(
      `INSERT INTO member_requests (organization_id, job_posting_id, base_manuscript_id, requested_by, instruction, request_key)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [organizationId, job.id, job.manuscript_id, userId, body, key],
    );
    return { request, job };
  } catch (err) {
    if (/duplicate key|unique/i.test(String(err.message))) return { error: 'busy' };
    throw err;
  }
}

/** 数字と見立ての手がかり（数字がなければ空） */
async function requestContext(db, jobId, now = new Date()) {
  const week = lastCompleteWeek(now);
  const metrics = await loadMetrics(db, [jobId], addDays(week, -7 * 5), week);
  const byWeek = metrics[Number(jobId)]?.jobmedley ?? {};
  if (!Object.keys(byWeek).length) return '';
  return metricsContext(byWeek, week, { judgement: judgeWeek(byWeek, week) });
}

async function createRequestBatch(db, req, { env, fetchImpl, sleep, effort }) {
  const base = await getManuscript(db, req.base_manuscript_id);
  const input = await buildManuscriptInput(db, req.job_posting_id);
  if (!base || !input) throw new Error('原稿が見つかりません');
  const [job] = await db.query('SELECT scout_plan FROM job_postings WHERE id = $1', [req.job_posting_id]);
  const params = requestParams(base.fields, {
    instruction: req.instruction,
    input,
    env,
    effort,
    context: await requestContext(db, req.job_posting_id),
    scoutPlan: job?.scout_plan ?? null,
  });
  return createBatch({ apiKey: env.ANTHROPIC_API_KEY, requests: [{ customId: `req-${req.id}`, params }], fetchImpl, sleep });
}

export async function submitMemberRequest(db, requestId, { env = {}, fetchImpl = fetch, sleep } = {}) {
  const [req] = await db.query("SELECT * FROM member_requests WHERE id = $1 AND status = 'working'", [requestId]);
  if (!req) return null;
  try {
    const batch = await createRequestBatch(db, req, { env, fetchImpl, sleep });
    await db.query('UPDATE member_requests SET batch_id = $2 WHERE id = $1', [req.id, batch.id]);
    return batch.id;
  } catch (err) {
    await db.query("UPDATE member_requests SET status = 'failed', error = $2 WHERE id = $1 AND status = 'working'", [req.id, String(err?.message ?? err).slice(0, 1000)]);
    throw err;
  }
}

/** 5つずつに分けて、順番に送る（LINEは1回に5つまで） */
async function pushAll(push, to, messages) {
  for (let i = 0; i < messages.length; i += 5) await push(to, messages.slice(i, i + 5));
}

const adminIds = (env) => (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);

/**
 * バッチの結果（1件）から、項目ごとの案・スカウトの作戦と送る相手・担当への連絡を取り出し、依頼した人に送る。
 * 担当への連絡があれば運営に知らせる。案が1つもなく担当への連絡だけなら forwarded（回数に数えない）
 * @returns {Promise<'done' | 'forwarded' | 'failed' | 'resubmitted' | 'skipped'>}
 */
export async function finishMemberRequest(db, req, result, { push = null, log = console.error, env = {}, fetchImpl = fetch, sleep } = {}) {
  try {
    const r = result?.result;
    if (r?.type !== 'succeeded') throw new Error(resultError(r));
    let res;
    try {
      res = messageResult(r.message);
    } catch (err) {
      // 最大品質で上限に届いて切れたら、1段下げて1回だけつくり直す
      const fallback = creativeFallbackEffort(env);
      if (err?.type === 'truncated' && fallback && !req.effort) {
        try {
          const batch = await createRequestBatch(db, req, { env, fetchImpl, sleep, effort: fallback });
          const rows = await db.query(
            "UPDATE member_requests SET batch_id = $2, effort = $3, checked_at = NULL WHERE id = $1 AND status = 'working' RETURNING id",
            [req.id, batch.id, fallback],
          );
          if (rows.length) return 'resubmitted';
        } catch (e) {
          log(e);
        }
      }
      throw err;
    }
    const base = await getManuscript(db, req.base_manuscript_id);
    const input = await buildManuscriptInput(db, req.job_posting_id);
    if (!base || !input) throw new Error('原稿が見つかりません');
    const parsed = parseRequestResult(res.text);
    const items = parsed.fields
      .map((f) => ({ key: f.key, options: keepValidOptions(f.options, base.fields, f.key, input) }))
      .filter((f) => f.options.length);
    if (parsed.scout) items.push({ key: SCOUT_KEY, options: [parsed.scout] });
    if (!items.length && !parsed.admin) throw new Error(parsed.fields.length ? '決まりに合う案ができませんでした' : '依頼を読み取れませんでした');
    const status = items.length ? 'done' : 'forwarded';
    const [claimed] = await db.query(
      `UPDATE member_requests SET status = $2, note = $3, admin_note = $4, usage = $5::jsonb, finished_at = now()
        WHERE id = $1 AND status = 'working' RETURNING *`,
      [req.id, status, parsed.note, parsed.admin, JSON.stringify(res.usage ?? {})],
    );
    if (!claimed) return 'skipped';
    const rows = items.length
      ? (
          await db.transaction(
            items.map((it) => ({
              text: `INSERT INTO revision_requests (organization_id, job_posting_id, base_manuscript_id, field_key, reason, requested_by, status, options, proposed_at, member_request_id)
                     VALUES ($1, $2, $3, $4, 'request', $5, 'proposed', $6::jsonb, now(), $7) RETURNING *`,
              params: [req.organization_id, req.job_posting_id, req.base_manuscript_id, it.key, req.requested_by, JSON.stringify(it.options), req.id],
            })),
          )
        ).map((x) => x[0])
      : [];
    const label = jobLabel({ facility_name: input.facilityName, job_type: input.jobType, employment_type: input.employmentType });
    // 担当への連絡は運営のLINEへ（会員の文もそのまま添える）
    if (parsed.admin && push) {
      const [who] = await db.query('SELECT o.name, u.display_name FROM organizations o LEFT JOIN line_users u ON u.line_user_id = $2 WHERE o.id = $1', [req.organization_id, req.requested_by]);
      const notice = `【担当への連絡】ご依頼#${req.id}\n${who?.name ?? ''}／${label}\n依頼：${who?.display_name ?? '会員'}さん\n${parsed.admin}\n\n会員の依頼の文：\n${req.instruction ?? 'おまかせ'}`;
      await Promise.all(adminIds(env).map((id) => push(id, [text(notice.slice(0, 4900))]).catch(log)));
    }
    if (push) {
      const scout = rows.some((x) => x.field_key === SCOUT_KEY);
      const fields = rows.filter((x) => x.field_key !== SCOUT_KEY);
      const head = rows.length
        ? [
            REQUEST_TEXTS.ready(label),
            parsed.note,
            fields.length ? REQUEST_TEXTS.pickHint : null,
            scout ? REQUEST_TEXTS.scoutHint : null,
            parsed.admin ? REQUEST_TEXTS.forwarded(parsed.admin) : null,
          ]
        : [REQUEST_TEXTS.forwardedOnly(label), parsed.note];
      const messages = [text(head.filter(Boolean).join('\n\n').slice(0, 4900)), ...rows.map((row) => optionsCarousel(row, { named: true }))];
      await pushAll(push, req.requested_by, messages).catch(log);
    }
    return status;
  } catch (err) {
    log(err);
    const rows = await db.query(
      "UPDATE member_requests SET status = 'failed', error = $2 WHERE id = $1 AND status = 'working' RETURNING id",
      [req.id, String(err?.message ?? err).slice(0, 1000)],
    );
    if (rows.length && push) await push(req.requested_by, [text(REQUEST_TEXTS.failed)]).catch(log);
    return 'failed';
  }
}

// ───── メッセージ ─────

function jobsMessage(jobs, left) {
  return quick(REQUEST_TEXTS.intro(left), jobs.map((j) => pb(jobLabel(j), `m=job&j=${j.id}`)));
}

function askMessage(job, left) {
  return quick(REQUEST_TEXTS.ask(jobLabel(job), left), [pb('おまかせで見直す', `m=auto&j=${job.id}`), pb('やめる', 'm=drop')]);
}

const sendActions = () => [pb('この内容で頼む', 'm=send'), pb('やめる', 'm=drop')];

/** 前の案（同じ依頼）：項目ごとに1枚、案1と［この案にする］［ほかの案も見る］ */
function reuseCarousel(items) {
  const bubble = (rev) => ({
    type: 'bubble',
    size: 'mega',
    header: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: fieldLabel(rev.field_key), weight: 'bold', color: '#06C755', size: 'sm', wrap: true }] },
    body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: short(optionPreview(rev.field_key, rev.options[0]), 400), size: 'sm', wrap: true }] },
    footer: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: [
        { type: 'button', style: 'primary', color: '#06C755', action: pb(rev.field_key === SCOUT_KEY ? 'この内容にする' : 'この案にする', `m=pick&r=${rev.id}&i=0`) },
        ...(rev.options.length > 1 ? [{ type: 'button', style: 'secondary', action: pb('ほかの案も見る', `m=more&r=${rev.id}`) }] : []),
      ],
    },
  });
  return { type: 'flex', altText: `前回のご依頼の案（${items.length}件）`, contents: { type: 'carousel', contents: items.slice(0, 12).map(bubble) } };
}

// ───── LINEの入口（lib/handler.js から呼ぶ） ─────

/** 依頼を記録して頭脳に出し、返事を決める（［この内容で頼む］［おまかせで見直す］［新しく頼む］） */
async function placeRequest({ member, userId, jobId, instruction, force, ctx }) {
  const orgId = member.organization_id;
  const r = await startMemberRequest(ctx.db, { organizationId: orgId, jobPostingId: jobId, instruction, userId, env: ctx.env, force });
  if (r.reuse) {
    const left = await revisionsLeft(ctx.db, orgId, ctx.env);
    const again = left
      ? [{ type: 'template', altText: '新しく頼む', template: { type: 'buttons', text: REQUEST_TEXTS.reuseNew(left).slice(0, 160), actions: [pb('新しく頼む', instruction ? 'm=send&n=1' : `m=auto&j=${r.job.id}&n=1`)] } }]
      : [];
    return [text(REQUEST_TEXTS.reuse), reuseCarousel(r.reuse.items), ...again];
  }
  if (r.error === 'busy') return [text(REQUEST_TEXTS.busy)];
  if (r.error === 'limit') return [text(REVISION_TEXTS.limit(Number(ctx.env.REVISION_DAILY_LIMIT) || DEFAULT_DAILY_LIMIT))];
  if (r.error === 'monthlyLimit') return [text(REVISION_TEXTS.monthlyLimit(monthlyLimitOf(ctx.env)))];
  if (r.error) return [text(REVISION_TEXTS.notFound)];
  try {
    await submitMemberRequest(ctx.db, r.request.id, { env: ctx.env, fetchImpl: ctx.fetch, sleep: ctx.sleep });
  } catch (err) {
    ctx.log(err);
    return [text(REQUEST_TEXTS.failed)];
  }
  await clearDraft(ctx.db, userId);
  return [text(REQUEST_TEXTS.started(await revisionsLeft(ctx.db, orgId, ctx.env)))];
}

/**
 * 依頼の入口のボタン。
 * @param {string} action jobmedley | job | send | auto | drop（fix・why はボタンで項目を選んでいたころのボタン。job と同じ）
 * @param {URLSearchParams} params
 */
export async function requestAction(action, params, member, userId, ctx) {
  if (member.organization_status === 'paused') return [text(REVISION_TEXTS.paused)];
  const orgId = member.organization_id;
  switch (action) {
    case 'jobmedley': {
      await clearDraft(ctx.db, userId);
      const jobs = await listMemberJobs(ctx.db, orgId);
      if (!jobs.length) return [text(REQUEST_TEXTS.noJobs)];
      const left = await revisionsLeft(ctx.db, orgId, ctx.env);
      if (!left) return [text(REVISION_TEXTS.monthlyLimit(monthlyLimitOf(ctx.env)))];
      if (jobs.length > 1) return [jobsMessage(jobs, left)];
      await startDraft(ctx.db, { organizationId: orgId, userId, jobId: jobs[0].id });
      return [askMessage(jobs[0], left)];
    }
    case 'job':
    case 'fix':
    case 'why': {
      const job = await findMemberJob(ctx.db, orgId, params.get('j'));
      if (!job) return [text(REVISION_TEXTS.notFound)];
      const left = await revisionsLeft(ctx.db, orgId, ctx.env);
      if (!left) return [text(REVISION_TEXTS.monthlyLimit(monthlyLimitOf(ctx.env)))];
      await startDraft(ctx.db, { organizationId: orgId, userId, jobId: job.id });
      return [askMessage(job, left)];
    }
    case 'auto': {
      const job = await findMemberJob(ctx.db, orgId, params.get('j'));
      if (!job) return [text(REVISION_TEXTS.notFound)];
      return placeRequest({ member, userId, jobId: job.id, instruction: null, force: params.get('n') === '1', ctx });
    }
    case 'send': {
      const draft = await getDraft(ctx.db, userId);
      if (!draft || !draft.alive || draft.organization_id !== orgId) {
        if (draft) await clearDraft(ctx.db, userId);
        return [text(REQUEST_TEXTS.expired)];
      }
      if (!draft.body.trim()) return [quick(REQUEST_TEXTS.empty, [pb('おまかせで見直す', `m=auto&j=${draft.job_posting_id}`), pb('やめる', 'm=drop')])];
      return placeRequest({ member, userId, jobId: draft.job_posting_id, instruction: draft.body, force: params.get('n') === '1', ctx });
    }
    case 'drop':
      await clearDraft(ctx.db, userId);
      return [text(REQUEST_TEXTS.dropped)];
    default:
      return null;
  }
}

/**
 * 下書きがある会員から届いた文を、依頼の文に足す（下書きがなければ null。ふつうのメッセージとして扱う）。
 * 有効時間を過ぎた下書きは消し、1日以内なら「受け付けが切れました」と返す
 */
export async function draftText(member, userId, received, ctx) {
  const draft = await getDraft(ctx.db, userId);
  if (!draft) return null;
  if (!draft.alive || draft.organization_id !== member.organization_id) {
    await clearDraft(ctx.db, userId);
    return draft.recent ? [text(REQUEST_TEXTS.expired)] : null;
  }
  const add = String(received ?? '').trim();
  if (!add) return null;
  const body = draft.body ? `${draft.body}\n${add}` : add;
  const left = await revisionsLeft(ctx.db, member.organization_id, ctx.env);
  if (body.length > DRAFT_MAX) {
    await ctx.db.query('UPDATE request_drafts SET updated_at = now() WHERE line_user_id = $1', [userId]);
    return [quick(REQUEST_TEXTS.tooLong(DRAFT_MAX), sendActions())];
  }
  if (!left) {
    await clearDraft(ctx.db, userId);
    return [text(REVISION_TEXTS.monthlyLimit(monthlyLimitOf(ctx.env)))];
  }
  await ctx.db.query('UPDATE request_drafts SET body = $2, updated_at = now() WHERE line_user_id = $1', [userId, body]);
  return [quick(REQUEST_TEXTS.received(left), sendActions())];
}

export const REQUEST_ACTIONS = ['jobmedley', 'job', 'fix', 'why', 'send', 'auto', 'drop'];
