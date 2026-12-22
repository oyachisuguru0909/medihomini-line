// 管理者（OMINAS）用の窓口。カルテのページ（LIFF）から呼ばれる。POST /api/app/admin
// 本文 { idToken, action, ... }。LINEログインで本人を確かめ、ADMIN_LINE_USER_IDS の人だけ通す。
import { getDb } from './db.js';
import { verifyIdToken, pushMessage } from './line.js';
import { loginChannelId } from './register.js';
import { isAdmin } from './handler.js';
import {
  getKarte, saveFacility, saveJobPosting, addStaffVoice, deleteStaffVoice, saveOrgSettings, KarteError,
  SERVICE_TYPES, EMPLOYMENT_TYPES, ONBOARDING, REFRESH_FIELDS, karteUrl,
} from './karte.js';
import { createBrainJob, getBrainJob, getManuscript, submitManuscriptJob } from './brain/jobs.js';
import { checkBrainBatches } from './brain/queue.js';
import { FIELDS } from './brain/manuscript.js';
import { saveMetrics, MetricsError, METRICS } from './metrics.js';
import { lastCompleteWeek } from './weeks.js';
import { runWeeklyReports } from './weekly.js';
import { runMonthly, checkMonthlyBundles, completeRefresh } from './monthly.js';
import { completeRevision } from './revisions.js';
import { adminTasks } from './tasks.js';
import { releaseChecklist } from './release.js';
import { writeScout, scoutCounts, ScoutError, DEFAULT_SCOUT_MONTHLY_LIMIT } from './scouts.js';

export const ADMIN_TEXTS = {
  loginFailed: 'LINEのログインを確認できませんでした。カルテのページを開き直してください。',
  notAdmin: 'このページは管理者だけが使えます。',
  notReady: 'カルテの準備ができていません（データベースかLIFFの設定を確認してください）。',
  noBrainKey: '頭脳のキー（ANTHROPIC_API_KEY）がまだ設定されていません。',
  failed: 'うまくいきませんでした。少し時間をおいて、もう一度お試しください。',
  submitFailed: (m) => `原稿の依頼を出せませんでした（${m}）。少し時間をおいて、もう一度お試しください。`,
  noLine: 'LINEのキー（LINE_CHANNEL_ACCESS_TOKEN）がないため送れません。',
  alreadyDone: 'すでに済んでいます（ほかの人が先に押したか、LINEのボタンで済ませています）。',
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export async function handleAdminApi(request, env, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? console.error;
  if (request.method !== 'POST') return json({ ok: false }, 405);
  const body = await request.json().catch(() => null);
  if (typeof body?.idToken !== 'string' || !body.idToken) return json({ ok: false, message: ADMIN_TEXTS.loginFailed }, 401);

  const db = deps.db !== undefined ? deps.db : getDb(env);
  const channelId = loginChannelId(env);
  if (!db || !channelId) return json({ ok: false, message: ADMIN_TEXTS.notReady }, 503);

  try {
    const claims = await verifyIdToken(body.idToken, channelId, fetchImpl);
    if (!claims) return json({ ok: false, message: ADMIN_TEXTS.loginFailed }, 401);
    if (!isAdmin(claims.sub, env)) return json({ ok: false, message: ADMIN_TEXTS.notAdmin }, 403);

    const token = env.LINE_CHANNEL_ACCESS_TOKEN;
    const push = token ? (to, messages) => pushMessage(to, messages, token, fetchImpl) : null;
    switch (body.action) {
      case 'karte':
        return json({
          ok: true,
          orgs: await getKarte(db),
          options: {
            serviceTypes: SERVICE_TYPES,
            employmentTypes: EMPLOYMENT_TYPES,
            onboarding: ONBOARDING,
            refreshFields: REFRESH_FIELDS.map((key) => ({ key, label: FIELDS.find((f) => f.key === key)?.label ?? key })),
            metrics: METRICS,
            lastWeek: lastCompleteWeek(deps.now ?? new Date()),
          },
          brainReady: Boolean(env.ANTHROPIC_API_KEY),
          released: env.RELEASED === 'true',
          tasks: await adminTasks(db, deps.now ?? new Date()),
          scouts: { counts: await scoutCounts(db), limit: Number(env.SCOUT_MONTHLY_LIMIT) || DEFAULT_SCOUT_MONTHLY_LIMIT },
        });
      case 'applied': {
        // 運営のやること：反映待ちの改善案を［反映しました］（LINEのボタンと同じ。依頼した人と選んだ人に知らせる）
        const rev = await completeRevision(db, { revisionId: body.id, adminId: claims.sub, push, log });
        if (!rev) return json({ ok: false, message: ADMIN_TEXTS.alreadyDone }, 409);
        return json({ ok: true, tasks: await adminTasks(db, deps.now ?? new Date()) });
      }
      case 'refreshed': {
        // 運営のやること：新着表示を［新着にしました］
        const run = await completeRefresh(db, { runId: body.id, adminId: claims.sub, push, log });
        if (!run) return json({ ok: false, message: ADMIN_TEXTS.alreadyDone }, 409);
        return json({ ok: true, tasks: await adminTasks(db, deps.now ?? new Date()) });
      }
      case 'release':
        // リリースの準備（読むだけ）
        return json({ ok: true, items: await releaseChecklist(db, { env, fetchImpl }) });
      case 'scout': {
        // スカウト文づくり：相手のプロフィールから、件名と本文を1通つくる（その場で返す。プロフィールと文は残さない）
        if (!env.ANTHROPIC_API_KEY) return json({ ok: false, message: ADMIN_TEXTS.noBrainKey }, 503);
        const scout = await writeScout(db, { jobPostingId: body.jobPostingId, profile: body.profile, by: claims.sub, env, fetchImpl, sleep: deps.sleep });
        return json({ ok: true, scout });
      }
      case 'saveFacility':
        return json({ ok: true, facility: await saveFacility(db, body.facility ?? {}) });
      case 'saveJob':
        return json({ ok: true, job: await saveJobPosting(db, body.job ?? {}) });
      case 'addVoice':
        return json({ ok: true, voice: await addStaffVoice(db, body.voice ?? {}) });
      case 'deleteVoice':
        return json({ ok: await deleteStaffVoice(db, body.id) });
      case 'generate': {
        if (!env.ANTHROPIC_API_KEY) return json({ ok: false, message: ADMIN_TEXTS.noBrainKey }, 503);
        const job = await createBrainJob(db, { kind: 'manuscript.generate', jobPostingId: Number(body.jobPostingId), requestedBy: claims.sub });
        // バッチに出すだけなので、すぐ返す（できたらLINEで知らせる。ページを開いていれば、確認のたびに受け取る）
        try {
          await submitManuscriptJob(db, job.id, { env, fetchImpl, sleep: deps.sleep });
        } catch (err) {
          log(err);
          return json({ ok: false, message: ADMIN_TEXTS.submitFailed(err.message ?? err) }, 502);
        }
        return json({ ok: true, jobId: job.id });
      }
      case 'job': {
        const id = Number(body.id);
        await checkBrainBatches(db, { env, fetchImpl, sleep: deps.sleep, push, log, karteUrl: karteUrl(env), jobId: id, leaseSec: 15 }).catch(log);
        return json({ ok: true, job: await getBrainJob(db, id) });
      }
      case 'manuscript':
        return json({ ok: true, manuscript: await getManuscript(db, Number(body.id)) });
      case 'saveOrgSettings':
        return json({ ok: true, organization: await saveOrgSettings(db, body.settings ?? {}) });
      case 'saveMetrics': {
        const m = body.metrics ?? {};
        const row = await saveMetrics(db, { jobPostingId: m.jobPostingId, media: m.media, weekStart: m.weekStart, values: m.values, by: claims.sub, now: deps.now });
        // 先週の数字が全部そろったら、週次レポートをすぐ送る（そろっていなければ何もしない）
        const [org] = await db.query('SELECT f.organization_id FROM job_postings j JOIN facilities f ON f.id = j.facility_id WHERE j.id = $1', [row.job_posting_id]);
        const weekly = push && org
          ? await runWeeklyReports(db, { now: deps.now, env, push, log, fetchImpl, sleep: deps.sleep, organizationId: org.organization_id, onlyWhenComplete: true }).catch((err) => (log(err), null))
          : null;
        return json({ ok: true, metrics: row, weeklySent: weekly?.sent ?? 0 });
      }
      case 'sendWeekly': {
        if (!push) return json({ ok: false, message: ADMIN_TEXTS.noLine }, 503);
        const r = await runWeeklyReports(db, { now: deps.now, env, push, log, fetchImpl, sleep: deps.sleep, organizationId: Number(body.organizationId), force: true });
        return json({ ok: true, ...r });
      }
      case 'startMonthly': {
        if (!push) return json({ ok: false, message: ADMIN_TEXTS.noLine }, 503);
        const r = await runMonthly(db, { now: deps.now, env, log, fetchImpl, sleep: deps.sleep, organizationId: Number(body.organizationId), force: true });
        const b = await checkMonthlyBundles(db, { env, push, log });
        return json({ ok: true, ...r, sent: b.sent });
      }
      default:
        return json({ ok: false, message: 'action がわかりません' }, 400);
    }
  } catch (err) {
    if (err instanceof KarteError || err instanceof MetricsError || err instanceof ScoutError) return json({ ok: false, message: err.message }, 400);
    log(err);
    return json({ ok: false, message: ADMIN_TEXTS.failed }, 500);
  }
}
