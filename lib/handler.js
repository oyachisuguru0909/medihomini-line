// LINEのイベント1つを処理して、返事（メッセージの配列）を決める。返事をしないときは null。
// 処理の順番：管理者のコマンド → 会員のメニュー → 契約前メニュー
// 登録そのものは、招待リンクから開く登録ページ（lib/register.js）で行う。
import {
  recordFollow,
  recordUnfollow,
  findMember,
  createOrganization,
  findOrganization,
  listOrganizations,
  listMembers,
  createInvite,
  removeMembership,
} from './store.js';
import { ROLE_LABEL, formatExpiry, inviteShareText, inviteUrl, shareUrl } from './invite.js';
import { KEYWORDS, MENU_WORDS, menuMessage, keywordReply, signupUrl } from './replies.js';
import { getMemberRichMenuId } from './richmenu.js';
import { karteUrl } from './karte.js';
import { jobmedleyAction, adminAppliedAction, JOBMEDLEY_ACTIONS } from './revisions.js';
import { requestAction, draftText, clearDraft, REQUEST_ACTIONS } from './requests.js';
import { CONSULT_TEXTS, CONSULT_TOPICS, answerConsult, clearConsult, consultStartMessage, getConsult, looksLikeSecret, startConsult } from './consult.js';
import { createCardLink, cardButtonMessage, CARD_TEXTS } from './card.js';
import { refreshAction, adminRefreshedAction } from './monthly.js';
import { strategyAction } from './strategy.js';
import { acceptCancellation, undoCancellationCommand } from './contract.js';

const text = (t) => ({ type: 'text', text: t });

export const TEXTS = {
  error: 'うまく処理できませんでした。少し時間をおいて、もう一度お試しください。',
  contractEnded: 'このご契約は終了しています。',
  notMember: '会員の登録がまだのようです。代表者さまから届いた招待の［登録する］から登録してください。',
  ownerOnly: '担当者の招待は、代表者さまだけができます。',
  preparing: 'この機能は準備中です。もうしばらくお待ちください。',
  consult: CONSULT_TEXTS.start,
  inviteNotReady: '招待リンクの準備ができていません（登録ページの設定待ち）。設定が終わってから、もう一度お試しください。',
  alreadyMember: (m) => `すでに「${m.organization_name}」の${ROLE_LABEL[m.role]}として登録されています。`,
};

export const ADMIN_HELP = `【管理メニュー】
契約登録 法人名
→ 契約をつくり、代表者さま用の招待を出す
契約一覧
→ 新しい順に20件
代表者招待 契約番号
→ 代表者さま用の招待を出し直す
解約受付 契約番号
→ 12か月目までなら12か月目の終わりに、それ以降は今の月の終わりに終える（代表者に知らせる）
解約取消 契約番号
→ 受け付けた解約を取り消す
申込リンク
→ 申し込みページのリンクを出す（テスト用）
自分の登録を解除
→ 自分のLINEを会員から外す（申し込みのテスト用）
カルテ
→ 事業所・求人・スタッフの声・毎週の数字を入れて、原稿をつくるページを開く`;

const STATUS_LABEL = { active: '利用中', paused: '停止中', canceled: '解約' };

// 会員のメニュー（ボタンは postback で、data は m=〇〇）。パソコン版で文字で送られても動くようにする
const MEMBER_WORDS = {
  ジョブメドレー管理: 'jobmedley',
  相談する: 'consult',
  会員ページ: 'mypage',
  '契約・担当者': 'contract',
  担当者を招待: 'invite',
  担当者の一覧: 'members',
  担当者一覧: 'members',
  カードの変更: 'card',
};

const postback = (label, action) => ({ type: 'postback', label, data: `m=${action}`, displayText: label });

const buttons = (altText, body, actions) => ({
  type: 'template',
  altText,
  template: { type: 'buttons', text: body.slice(0, 160), actions },
});

/** 会員用のメニュー（パソコン版LINEで「メニュー」と送られたとき） */
export function memberMenuMessage() {
  return buttons('メニュー', '下から選んでください。', [
    postback('ジョブメドレー管理', 'jobmedley'),
    postback('相談する', 'consult'),
    postback('会員ページ', 'mypage'),
    postback('契約・担当者', 'contract'),
  ]);
}

function contractMenu(member) {
  const actions =
    member.role === 'owner'
      ? [postback('担当者を招待', 'invite'), postback('担当者の一覧', 'members'), postback('カードの変更', 'card')]
      : [postback('担当者の一覧', 'members')];
  return buttons('契約・担当者', `${member.organization_name}\n${ROLE_LABEL[member.role]}として登録されています。`, actions);
}

/** 招待をつくったときの返事：［LINEで送る］ボタンと、転送・コピー用の案内文 */
export function inviteMessages({ invite, organizationName, liffId, intro }) {
  const share = inviteShareText({
    role: invite.role,
    organizationName,
    url: inviteUrl(liffId, invite.code),
    expiry: formatExpiry(invite.expires_at),
  });
  const link = shareUrl(share);
  const body = `${intro}\n［LINEで送る］で送り先を選べます。パソコンの場合は、次のメッセージをコピーして送ってください。`;
  const first =
    link.length <= 1000 && body.length <= 160
      ? buttons(intro, body, [{ type: 'uri', label: 'LINEで送る', uri: link }])
      : text(`${intro}\n次のメッセージを、そのまま送ってください。`);
  return [first, text(share)];
}

export function isAdmin(userId, env) {
  const ids = (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);
  return ids.includes(userId);
}

async function profileName(userId, ctx) {
  try {
    return (await ctx.line.getProfile(userId)).displayName ?? null;
  } catch (err) {
    ctx.log(err);
    return null;
  }
}

/** 会員用のリッチメニューに切り替える（登録済みのときだけ。失敗しても止めない） */
async function showMemberMenu(userId, ctx) {
  try {
    const richMenuId = await getMemberRichMenuId(ctx.db, ctx.env);
    if (richMenuId) await ctx.line.linkRichMenu(userId, richMenuId);
  } catch (err) {
    ctx.log(err);
  }
}

async function issueInvite({ organizationId, organizationName, role, userId, intro }, ctx) {
  const liffId = ctx.env.LIFF_ID;
  if (!liffId) return [text(TEXTS.inviteNotReady)];
  const invite = await createInvite(ctx.db, { organizationId, role, createdBy: userId });
  return inviteMessages({ invite, organizationName, liffId, intro: intro(formatExpiry(invite.expires_at)) });
}

const ownerInvite = (org, userId, ctx) =>
  issueInvite(
    {
      organizationId: org.id,
      organizationName: org.name,
      role: 'owner',
      userId,
      intro: (expiry) => `契約#${org.id}「${org.name}」の代表者さま用の招待です（${expiry}まで）。`,
    },
    ctx,
  );

async function adminCommand(t, userId, ctx) {
  if (t === '管理' || t === '管理メニュー') return [text(ADMIN_HELP)];

  const register = t.match(/^契約登録(.*)$/s);
  if (register) {
    const name = register[1].trim().slice(0, 100);
    if (!name) return [text('法人名を続けて送ってください。\n例：契約登録 株式会社〇〇')];
    const org = await createOrganization(ctx.db, name);
    return [text(`契約#${org.id}「${org.name}」を登録しました。`), ...(await ownerInvite(org, userId, ctx))];
  }

  if (t === '契約一覧') {
    const orgs = await listOrganizations(ctx.db);
    if (orgs.length === 0) return [text('まだ契約はありません。')];
    const lines = orgs.map(
      (o) => `#${o.id} ${o.name}（${STATUS_LABEL[o.status] ?? o.status}）代表者${o.owners}・担当者${o.staff}`,
    );
    return [text(`【契約一覧】新しい順\n${lines.join('\n')}`)];
  }

  if (t === 'カルテ') {
    const url = karteUrl(ctx.env);
    return [text(url ? `カルテ（事業所・求人・原稿）\n${url}\nパソコンのブラウザでも開けます（LINEでログイン）。` : 'カルテのページの設定（LIFF_ADMIN_ID）がまだです。')];
  }

  if (t === '申込リンク') {
    const url = signupUrl(ctx.env);
    return [text(url ? `申し込みページ（テスト用）\n${url}` : '申し込みページの設定（LIFF_SIGNUP_ID）がまだです。')];
  }

  if (t === '自分の登録を解除') {
    const removed = await removeMembership(ctx.db, userId);
    if (removed) await ctx.line.unlinkRichMenu(userId).catch(ctx.log);
    return [text(removed ? '会員の登録を外しました。契約前のメニューに戻ります。' : '会員には登録されていません。')];
  }

  const cancel = t.match(/^解約(受付|取消)\s*#?(\d+)$/);
  if (cancel) {
    const id = Number(cancel[2]);
    const opts = { env: ctx.env, fetchImpl: ctx.fetch, push: ctx.line.push, log: ctx.log };
    const message = cancel[1] === '受付' ? await acceptCancellation(ctx.db, id, opts) : await undoCancellationCommand(ctx.db, id, opts);
    return [text(message)];
  }

  const reissue = t.match(/^代表者招待\s*#?(\d+)$/);
  if (reissue) {
    const org = await findOrganization(ctx.db, Number(reissue[1]));
    if (!org) return [text(`契約#${reissue[1]}は見つかりませんでした。「契約一覧」で番号を確認してください。`)];
    return ownerInvite(org, userId, ctx);
  }

  return null;
}

// ほかのメニューに移ったら、依頼の下書き（文をためている途中）と相談の受付を終える（続けて送られた文を、依頼に足したり相談として答えたりしない）
const DRAFT_RESET = ['menu', 'contract', 'invite', 'members', 'consult', 'card', 'mypage'];

async function memberAction(action, member, userId, ctx, params = new URLSearchParams()) {
  if (member.organization_status === 'canceled') return [text(TEXTS.contractEnded)];
  if (REQUEST_ACTIONS.includes(action)) {
    await clearConsult(ctx.db, userId);
    return requestAction(action, params, member, userId, ctx);
  }
  if (JOBMEDLEY_ACTIONS.includes(action)) return jobmedleyAction(action, params, member, userId, ctx);
  if (DRAFT_RESET.includes(action)) {
    await clearDraft(ctx.db, userId);
    if (action !== 'consult') await clearConsult(ctx.db, userId);
  }
  switch (action) {
    case 'menu':
      return [memberMenuMessage()];
    case 'contract':
      return [contractMenu(member)];
    case 'invite':
      if (member.role !== 'owner') return [text(TEXTS.ownerOnly)];
      return issueInvite(
        {
          organizationId: member.organization_id,
          organizationName: member.organization_name,
          role: 'staff',
          userId,
          intro: (expiry) => `担当者の招待をつくりました（${expiry}まで）。`,
        },
        ctx,
      );
    case 'members': {
      const rows = await listMembers(ctx.db, member.organization_id);
      const lines = rows.map((r) => `${ROLE_LABEL[r.role]}：${r.display_name ?? '（名前なし）'}`);
      return [text(`「${member.organization_name}」の登録者\n${lines.join('\n')}`)];
    }
    case 'consult':
      await startConsult(ctx.db, { organizationId: member.organization_id, userId });
      return [consultStartMessage()];
    case 'ask': {
      // ［相談する］の話題のボタン。［その他］は文で送ってもらう。ほかは、その話題について答える
      const topic = params.get('t');
      if (!CONSULT_TOPICS[topic]) return null;
      await clearDraft(ctx.db, userId);
      await startConsult(ctx.db, { organizationId: member.organization_id, userId, topic });
      if (topic === 'other') return [text(CONSULT_TEXTS.other)];
      if (!ctx.env.ANTHROPIC_API_KEY) return [text(CONSULT_TEXTS.manual)];
      return { later: () => answerConsult(ctx, { member, userId, topicKey: topic }) };
    }
    case 'refresh':
      return refreshAction(params, member, userId, ctx);
    case 'stg':
      return strategyAction(params, member, userId, ctx);
    case 'card': {
      if (member.role !== 'owner') return [text(CARD_TEXTS.ownerOnly)];
      if (!ctx.env.STRIPE_SECRET_KEY || !ctx.baseUrl) return [text(CARD_TEXTS.notReady)];
      const url = await createCardLink(ctx.db, { organizationId: member.organization_id, userId, baseUrl: ctx.baseUrl });
      return [cardButtonMessage(url)];
    }
    case 'mypage': {
      const id = ctx.env.LIFF_MYPAGE_ID;
      if (!id) return [text(TEXTS.preparing)];
      return [
        buttons('会員ページ', 'ご契約の状態、求人と原稿、改善案の依頼の状況を見られます。', [
          { type: 'uri', label: '会員ページを開く', uri: `https://liff.line.me/${id}` },
        ]),
      ];
    }
    default:
      return null;
  }
}

async function onText(userId, received, ctx) {
  const t = String(received ?? '').normalize('NFKC').trim();
  const db = userId ? ctx.db : null;

  if (db && isAdmin(userId, ctx.env)) {
    const reply = await adminCommand(t, userId, ctx);
    if (reply) return reply;
  }

  let member = null;
  if (db) {
    try {
      member = await findMember(db, userId);
    } catch (err) {
      ctx.log(err); // データベースに届かないときは、契約前メニューとして返す
    }
  }
  const isMenu = MENU_WORDS.includes(t.toLowerCase());

  if (member) {
    const action = isMenu ? 'menu' : MEMBER_WORDS[t];
    if (action) return memberAction(action, member, userId, ctx);
    if (t === KEYWORDS.contracted && ctx.env.RELEASED === 'true') return [text(TEXTS.alreadyMember(member))];
    if (member.organization_status !== 'canceled') {
      // IDやパスワードらしき文は、依頼にも相談にも使わず、保存もしない（指示書3章）
      if (looksLikeSecret(received)) return [text(CONSULT_TEXTS.secret)];
      // 依頼の下書きがあれば、届いた文をそのまま依頼に足す
      const drafted = await draftText(member, userId, received, ctx);
      if (drafted) return drafted;
      // 相談の受付中なら、頭脳が答える（受付の外の文は、担当が管理画面のチャットで返す）
      const consult = await getConsult(ctx.db, userId);
      if (consult?.alive && consult.organization_id === member.organization_id && String(received ?? '').trim()) {
        if (!ctx.env.ANTHROPIC_API_KEY) return null;
        return { later: () => answerConsult(ctx, { member, userId, input: received }) };
      }
    }
  }

  if (isMenu) return [menuMessage()];
  return keywordReply(t, ctx.env);
}

async function onPostback(userId, data, ctx) {
  if (!userId || !ctx.db) return null;
  const params = new URLSearchParams(data ?? '');
  const action = params.get('m');
  if (!action) return null;
  if (action === 'applied') return isAdmin(userId, ctx.env) ? adminAppliedAction(params, userId, ctx) : null;
  if (action === 'refreshed') return isAdmin(userId, ctx.env) ? adminRefreshedAction(params, userId, ctx) : null;
  const member = await findMember(ctx.db, userId);
  if (!member) return [text(TEXTS.notMember)];
  return memberAction(action, member, userId, ctx, params);
}

async function onFollow(userId, ctx) {
  await recordFollow(ctx.db, userId, await profileName(userId, ctx));
  if (await findMember(ctx.db, userId)) await showMemberMenu(userId, ctx);
}

/**
 * @param {object} event LINEのWebhookイベント
 * @param {{ env: object, db: object | null, line: object, log: Function }} ctx
 * @returns {Promise<object[] | null>}
 */
export async function handleEvent(event, ctx) {
  const userId = event?.source?.type === 'user' ? event.source.userId : null;
  switch (event?.type) {
    case 'follow':
      if (userId && ctx.db) await onFollow(userId, ctx);
      return null; // あいさつは、LINE管理画面の「あいさつメッセージ」が送る
    case 'unfollow':
      if (userId && ctx.db) await recordUnfollow(ctx.db, userId);
      return null;
    case 'postback':
      return onPostback(userId, event.postback?.data, ctx);
    case 'message':
      return event.message?.type === 'text' ? onText(userId, event.message.text, ctx) : null;
    default:
      return null;
  }
}
