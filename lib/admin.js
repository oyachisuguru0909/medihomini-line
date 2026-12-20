// 管理者（OMINAS）用の窓口。カルテのページ（LIFF）から呼ばれる。POST /api/app/admin
// 本文 { idToken, action, ... }。LINEログインで本人を確かめ、ADMIN_LINE_USER_IDS の人だけ通す。
import { getDb } from './db.js';
import { verifyIdToken, pushMessage } from './line.js';
import { loginChannelId } from './register.js';
import { isAdmin } from './handler.js';
import { getKarte, saveFacility, saveJobPosting, addStaffVoice, deleteStaffVoice, KarteError, SERVICE_TYPES, EMPLOYMENT_TYPES, karteUrl } from './karte.js';
import { createBrainJob, getBrainJob, getManuscript, submitManuscriptJob } from './brain/jobs.js';
import { checkBrainBatches } from './brain/queue.js';

export const ADMIN_TEXTS = {
  loginFailed: 'LINEのログインを確認できませんでした。カルテのページを開き直してください。',
  notAdmin: 'このページは管理者だけが使えます。',
  notReady: 'カルテの準備ができていません（データベースかLIFFの設定を確認してください）。',
  noBrainKey: '頭脳のキー（ANTHROPIC_API_KEY）がまだ設定されていません。',
  failed: 'うまくいきませんでした。少し時間をおいて、もう一度お試しください。',
  submitFailed: (m) => `原稿の依頼を出せませんでした（${m}）。少し時間をおいて、もう一度お試しください。`,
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

    switch (body.action) {
      case 'karte':
        return json({
          ok: true,
          orgs: await getKarte(db),
          options: { serviceTypes: SERVICE_TYPES, employmentTypes: EMPLOYMENT_TYPES },
          brainReady: Boolean(env.ANTHROPIC_API_KEY),
        });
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
        const token = env.LINE_CHANNEL_ACCESS_TOKEN;
        const push = token ? (to, messages) => pushMessage(to, messages, token, fetchImpl) : null;
        await checkBrainBatches(db, { env, fetchImpl, sleep: deps.sleep, push, log, karteUrl: karteUrl(env), jobId: id, leaseSec: 15 }).catch(log);
        return json({ ok: true, job: await getBrainJob(db, id) });
      }
      case 'manuscript':
        return json({ ok: true, manuscript: await getManuscript(db, Number(body.id)) });
      default:
        return json({ ok: false, message: 'action がわかりません' }, 400);
    }
  } catch (err) {
    if (err instanceof KarteError) return json({ ok: false, message: err.message }, 400);
    log(err);
    return json({ ok: false, message: ADMIN_TEXTS.failed }, 500);
  }
}
