// 登録ページ（LIFF）から呼ばれる窓口。POST /api/app/register
// 本文：{ t: 招待リンクの合言葉, idToken: LINEログインのIDトークン, preview?: true }
// preview のときは確認だけ（「〇〇の担当者として登録します」を出すため）。preview なしで登録する。
import { getDb } from './db.js';
import { verifyIdToken, linkRichMenu, pushMessage, getBotInfo } from './line.js';
import { findInvite, findMember, redeemInvite } from './store.js';
import { ROLE_LABEL, TOKEN_RE, chatUrl } from './invite.js';
import { getMemberRichMenuId } from './richmenu.js';
import { monthlyLimitOf } from './revisions.js';

export const REGISTER_TEXTS = {
  notFound: 'この招待リンクは見つかりませんでした。招待した方に、もう一度送ってもらってください。',
  used: 'この招待リンクは、すでに使われています。新しい招待を送ってもらってください。',
  expired: 'この招待リンクは、有効期限が切れています。新しい招待を送ってもらってください。',
  ended: 'このご契約は終了しているため、登録できません。',
  otherContract: 'すでに別のご契約で登録されています。変更したい場合は、LINEのトークで担当までご連絡ください。',
  loginFailed: 'LINEのログインを確認できませんでした。招待リンクを開き直してください。',
  error: 'うまく登録できませんでした。少し時間をおいて、もう一度お試しください。',
};

export const registeredText = (organizationName, role, limit = 4) =>
  `「${organizationName}」の${ROLE_LABEL[role]}として登録しました。
下のメニューからご利用ください（パソコン版のLINEでは「メニュー」と送ってください）。

原稿やスカウトを直したいときは、［ジョブメドレー管理］から頼めます（1か月に${limit}回まで）。直したいことは、1回にまとめて送ってください。1つの求人の原稿・スカウトで推すこと・送る相手を、まとめて1回として受け付けます。`;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const fail = (key, status) => json({ ok: false, message: REGISTER_TEXTS[key] }, status);

function inviteProblem(invite) {
  if (!invite) return 'notFound';
  if (invite.organization_status === 'canceled') return 'ended';
  if (invite.used_at) return 'used';
  if (invite.expired) return 'expired';
  return null;
}

/** LINEログインのチャネルID。LIFF ID（「チャネルID-文字列」）の前半と同じなので、なければそこから取る */
export const loginChannelId = (env) => env.LINE_LOGIN_CHANNEL_ID || (env.LIFF_ID ?? '').split('-')[0] || null;

const CACHE_MS = 60 * 60 * 1000;
let botCache = null;

/** テスト用 */
export function resetBotCache() {
  botCache = null;
}

/** 登録後に開く、このLINE公式アカウントのトークのリンク（友だち追加のリンクにもなる。取れなければ null） */
export async function officialChatUrl(env, fetchImpl = fetch, log = console.error) {
  if (!botCache || Date.now() - botCache.at > CACHE_MS) {
    try {
      const info = await getBotInfo(env.LINE_CHANNEL_ACCESS_TOKEN, fetchImpl);
      botCache = { at: Date.now(), basicId: info.basicId };
    } catch (err) {
      log(err);
      return null;
    }
  }
  return botCache.basicId ? chatUrl(botCache.basicId) : null;
}

/** 登録できたら：会員用リッチメニューに切り替え、トークにも登録のお知らせを送る（失敗しても登録は取り消さない） */
async function afterRegistered(db, userId, organizationName, role, env, fetchImpl, log) {
  const token = env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token) return;
  try {
    const richMenuId = await getMemberRichMenuId(db, env);
    if (richMenuId) await linkRichMenu(userId, richMenuId, token, fetchImpl);
  } catch (err) {
    log(err);
  }
  await pushMessage(userId, [{ type: 'text', text: registeredText(organizationName, role, monthlyLimitOf(env)) }], token, fetchImpl).catch(log);
}

export async function handleRegister(request, env, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const log = deps.log ?? console.error;
  if (request.method !== 'POST') return json({ ok: false }, 405);

  const body = await request.json().catch(() => null);
  const token = body?.t;
  const idToken = body?.idToken;
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return fail('notFound', 400);
  if (typeof idToken !== 'string' || !idToken) return fail('loginFailed', 400);

  const db = deps.db !== undefined ? deps.db : getDb(env);
  const channelId = loginChannelId(env);
  if (!db || !channelId) {
    log('登録に必要な設定（DATABASE_URL、LIFF_ID）がありません');
    return fail('error', 500);
  }

  try {
    const claims = await verifyIdToken(idToken, channelId, fetchImpl);
    if (!claims) return fail('loginFailed', 401);
    const userId = claims.sub;

    const invite = await findInvite(db, token);
    if (!invite) return fail('notFound', 404);

    const member = await findMember(db, userId);
    if (member) {
      if (member.organization_id !== invite.organization_id) return fail('otherContract', 409);
      return json({
        ok: true,
        already: true,
        organizationName: member.organization_name,
        role: ROLE_LABEL[member.role],
        chatUrl: await officialChatUrl(env, fetchImpl, log),
      });
    }

    const problem = inviteProblem(invite);
    if (problem) return fail(problem, 410);

    if (body.preview === true) {
      return json({ ok: true, organizationName: invite.organization_name, role: ROLE_LABEL[invite.role] });
    }

    const done = await redeemInvite(db, { code: token, userId, displayName: claims.name ?? null });
    if (!done) return fail('used', 409); // 同時に別の人が使った

    await afterRegistered(db, userId, invite.organization_name, done.role, env, fetchImpl, log);
    return json({
      ok: true,
      organizationName: invite.organization_name,
      role: ROLE_LABEL[done.role],
      chatUrl: await officialChatUrl(env, fetchImpl, log),
    });
  } catch (err) {
    log(err);
    return fail('error', 500);
  }
}
