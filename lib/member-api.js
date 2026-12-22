// 会員ページ（LIFF）から呼ばれる窓口。POST /api/app/member
// 本文 { idToken, action, ... }。LINEログインで本人を確かめ、その人の契約の中身だけを返す（ほかの契約は見えない）。
import { getDb } from './db.js';
import { adoptStrategy, strategiesByJob, STRATEGY_TEXTS } from './strategy.js';
import { verifyIdToken } from './line.js';
import { loginChannelId } from './register.js';
import { findMember } from './store.js';
import { getManuscript } from './brain/jobs.js';
import { createCardLink } from './card.js';
import { memberReport } from './monthly.js';
import { weekRange } from './weeks.js';
import { fieldLabel, memberRevisionsUsed, monthlyLimitOf } from './revisions.js';

export const MEMBER_TEXTS = {
  loginFailed: 'LINEのログインを確認できませんでした。会員ページを開き直してください。',
  notMember: '会員の登録が見つかりませんでした。代表者さまから届いた招待の［登録する］から登録してください。',
  notReady: '会員ページの準備ができていません。お手数ですが［相談する］からお知らせください。',
  notFound: '見つかりませんでした。',
  ownerOnly: 'カードの変更は、代表者さまだけができます。',
  failed: 'うまくいきませんでした。少し時間をおいて、もう一度お試しください。',
};

export const ORG_STATUS_LABEL = { active: '利用中', paused: '停止中（お支払いの確認待ち）', canceled: '終了' };
export const JOB_STATUS_LABEL = { draft: '準備中', active: '掲載中', stopped: '停止中' };
export const REVISION_STATUS_LABEL = {
  proposing: '案をつくっています',
  proposed: '案が届いています',
  queued: '反映待ち',
  applied: '反映しました',
  canceled: 'やめました',
  failed: 'つくれませんでした',
};
export const REQUEST_STATUS_LABEL = {
  working: '案をつくっています',
  done: '案をお送りしました',
  forwarded: '担当が確認します（回数に数えません）',
  failed: 'つくれませんでした（回数に数えません）',
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

/** 会員ページのはじめの画面：契約・求人と原稿・改善案の依頼 */
export async function memberHome(db, member, env = {}) {
  const [org] = await db.query(
    `SELECT name, status, plan, paid_through::text AS paid_through, cancel_at, created_at,
            created_at + interval '12 months' - interval '1 day' AS min_term_end
       FROM organizations WHERE id = $1`,
    [member.organization_id],
  );
  const jobs = await db.query(
    `SELECT j.id, j.job_type, j.employment_type, j.status, f.name AS facility_name, m.id AS manuscript_id, m.created_at AS manuscript_at
       FROM job_postings j
       JOIN facilities f ON f.id = j.facility_id
       LEFT JOIN LATERAL (SELECT id, created_at FROM manuscripts WHERE job_posting_id = j.id ORDER BY id DESC LIMIT 1) m ON true
      WHERE f.organization_id = $1
      ORDER BY f.id, j.id`,
    [member.organization_id],
  );
  const latest = await db.query(
    `SELECT DISTINCT ON (m.job_posting_id) m.job_posting_id, m.week_start::text AS week_start, m.views, m.applications, m.scouts_sent, m.scout_replies
       FROM job_metrics m
       JOIN job_postings j ON j.id = m.job_posting_id
       JOIN facilities f ON f.id = j.facility_id
      WHERE f.organization_id = $1 AND m.media = 'jobmedley'
      ORDER BY m.job_posting_id, m.week_start DESC`,
    [member.organization_id],
  );
  const reports = await db.query(
    `SELECT id, report->>'label' AS label FROM monthly_runs
      WHERE organization_id = $1 AND status = 'sent' AND (report->>'hasData')::boolean
      ORDER BY month DESC LIMIT 12`,
    [member.organization_id],
  );
  const latestBy = Object.fromEntries(
    latest.map((m) => [
      m.job_posting_id,
      { week: m.week_start, range: weekRange(m.week_start), views: m.views, applications: m.applications, scoutsSent: m.scouts_sent, scoutReplies: m.scout_replies },
    ]),
  );
  const requests = await db.query(
    `SELECT r.id, r.instruction, r.status, r.created_at, j.job_type, f.name AS facility_name
       FROM member_requests r
       JOIN job_postings j ON j.id = r.job_posting_id
       JOIN facilities f ON f.id = j.facility_id
      WHERE r.organization_id = $1
      ORDER BY r.id DESC LIMIT 5`,
    [member.organization_id],
  );
  const revisions = await db.query(
    `SELECT r.id, r.field_key, r.status, r.created_at, r.applied_at, j.job_type, f.name AS facility_name
       FROM revision_requests r
       JOIN job_postings j ON j.id = r.job_posting_id
       JOIN facilities f ON f.id = j.facility_id
      WHERE r.organization_id = $1
      ORDER BY r.id DESC LIMIT 10`,
    [member.organization_id],
  );
  const strategies = await strategiesByJob(db, { organizationId: member.organization_id });
  const strategyView = (r) => (r ? { id: r.id, points: r.strategy?.points ?? [], angles: r.strategy?.angles ?? [], aim: r.strategy?.aim ?? '', adoptedAt: r.adopted_at ?? null } : null);
  return {
    organization: {
      name: org.name,
      status: org.status,
      statusLabel: ORG_STATUS_LABEL[org.status] ?? org.status,
      startedAt: org.created_at,
      minTermEnd: org.plan === 'annual' && org.paid_through ? org.paid_through : org.min_term_end,
      plan: org.plan,
      planLabel: org.plan === 'annual' ? '1年分まとめて払い' : '毎月払い',
      paidThrough: org.paid_through,
      cancelAt: org.cancel_at,
    },
    revisionLimit: { used: await memberRevisionsUsed(db, member.organization_id), limit: monthlyLimitOf(env) },
    me: { role: member.role, roleLabel: member.role === 'owner' ? '代表者' : '担当者', name: member.display_name },
    jobs: jobs.map((j) => ({
      id: j.id,
      label: `${j.facility_name}・${j.job_type}${j.employment_type ? `（${j.employment_type}）` : ''}`,
      statusLabel: JOB_STATUS_LABEL[j.status] ?? j.status,
      manuscriptId: j.manuscript_id,
      manuscriptAt: j.manuscript_at,
      latest: latestBy[j.id] ?? null,
      // スカウトの作戦：いま使っているもの（選んだもの）と、返事待ちの案
      strategy: strategies[j.id] ? { current: strategyView(strategies[j.id].current), pending: strategyView(strategies[j.id].pending) } : null,
    })),
    reports: reports.map((r) => ({ id: r.id, label: r.label })),
    requests: requests.map((r) => ({
      id: r.id,
      label: `${r.facility_name}・${r.job_type}`,
      text: r.instruction ? (r.instruction.length > 60 ? `${r.instruction.slice(0, 59)}…` : r.instruction) : 'おまかせで見直す',
      statusLabel: REQUEST_STATUS_LABEL[r.status] ?? r.status,
      createdAt: r.created_at,
    })),
    revisions: revisions.map((r) => ({
      id: r.id,
      label: `${r.facility_name}・${r.job_type}／${fieldLabel(r.field_key)}`,
      statusLabel: REVISION_STATUS_LABEL[r.status] ?? r.status,
      createdAt: r.created_at,
      appliedAt: r.applied_at,
    })),
  };
}

/** その契約の原稿だけを返す（直すところ・使った量などの運営向けの情報は渡さない） */
export async function memberManuscript(db, member, manuscriptId) {
  const id = Number(manuscriptId);
  if (!Number.isInteger(id)) return null;
  const [own] = await db.query(
    `SELECT m.id FROM manuscripts m
       JOIN job_postings j ON j.id = m.job_posting_id
       JOIN facilities f ON f.id = j.facility_id
      WHERE m.id = $1 AND f.organization_id = $2`,
    [id, member.organization_id],
  );
  if (!own) return null;
  const m = await getManuscript(db, id);
  return { id: m.id, fields: m.fields, createdAt: m.created_at };
}

export async function handleMemberApi(request, env, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? console.error;
  if (request.method !== 'POST') return json({ ok: false }, 405);
  const body = await request.json().catch(() => null);
  if (typeof body?.idToken !== 'string' || !body.idToken) return json({ ok: false, message: MEMBER_TEXTS.loginFailed }, 401);
  const db = deps.db !== undefined ? deps.db : getDb(env);
  const channelId = loginChannelId(env);
  if (!db || !channelId) return json({ ok: false, message: MEMBER_TEXTS.notReady }, 503);
  try {
    const claims = await verifyIdToken(body.idToken, channelId, fetchImpl);
    if (!claims) return json({ ok: false, message: MEMBER_TEXTS.loginFailed }, 401);
    const member = await findMember(db, claims.sub);
    if (!member) return json({ ok: false, message: MEMBER_TEXTS.notMember }, 403);
    switch (body.action) {
      case 'home':
        return json({ ok: true, ...(await memberHome(db, member, env)) });
      case 'manuscript': {
        const m = await memberManuscript(db, member, body.id);
        return m ? json({ ok: true, manuscript: m }) : json({ ok: false, message: MEMBER_TEXTS.notFound }, 404);
      }
      case 'report': {
        const report = await memberReport(db, member.organization_id, body.id);
        return report ? json({ ok: true, report }) : json({ ok: false, message: MEMBER_TEXTS.notFound }, 404);
      }
      case 'strategy': {
        // 会員ページの［この作戦で送る］（LINEのボタンと同じ。見直しの回数には数えない）
        if (member.organization_status === 'paused') return json({ ok: false, message: STRATEGY_TEXTS.paused }, 403);
        const r = await adoptStrategy(db, { id: body.id, organizationId: member.organization_id, userId: claims.sub });
        return json({ ok: r.ok, message: r.text }, r.ok ? 200 : 409);
      }
      case 'card': {
        if (member.role !== 'owner') return json({ ok: false, message: MEMBER_TEXTS.ownerOnly }, 403);
        if (!env.STRIPE_SECRET_KEY) return json({ ok: false, message: MEMBER_TEXTS.notReady }, 503);
        const url = await createCardLink(db, { organizationId: member.organization_id, userId: claims.sub, baseUrl: new URL(request.url).origin });
        return json({ ok: true, url });
      }
      default:
        return json({ ok: false, message: 'action がわかりません' }, 400);
    }
  } catch (err) {
    log(err);
    return json({ ok: false, message: MEMBER_TEXTS.failed }, 500);
  }
}
