// LINEのイベント1つを処理して、返事（メッセージの配列）を決める。返事をしないときは null。
// 処理の順番：管理者のコマンド → 招待コード → 会員のメニュー → 契約前メニュー
import {
  recordFollow,
  recordUnfollow,
  findMember,
  createOrganization,
  findOrganization,
  listOrganizations,
  listMembers,
  createInvite,
  findInvite,
  redeemInvite,
} from './store.js';
import {
  ROLE_LABEL,
  parseInviteCode,
  formatExpiry,
  inviteShareText,
  invitePageUrl,
  shareUrl,
} from './invite.js';
import { KEYWORDS, MENU_WORDS, menuMessage, keywordReply } from './replies.js';

const text = (t) => ({ type: 'text', text: t });

export const TEXTS = {
  error: 'うまく処理できませんでした。少し時間をおいて、もう一度お試しください。',
  codeNotFound: '招待コードが見つかりませんでした。コードをもう一度お確かめください。',
  codeUsed: 'この招待コードは、すでに使われています。新しい招待を送ってもらってください。',
  codeExpired: 'この招待コードは、有効期限が切れています。新しい招待を送ってもらってください。',
  contractEnded: 'このご契約は終了しています。',
  otherContract: 'すでに別のご契約で登録されています。変更したい場合は、このトークで担当までご連絡ください。',
  notMember: '会員の登録がまだのようです。代表者さまから届いた招待のリンクから登録してください。',
  ownerOnly: '担当者の招待は、代表者さまだけができます。',
  preparing: 'この機能は準備中です。もうしばらくお待ちください。',
  consult: 'ご相談をそのまま送ってください。担当からお返事します。',
  alreadyMember: (m) => `すでに「${m.organization_name}」の${ROLE_LABEL[m.role]}として登録されています。`,
  registered: (orgName, role) =>
    `「${orgName}」の${ROLE_LABEL[role]}として登録しました。
下のメニューからご利用ください（パソコン版のLINEでは「メニュー」と送ってください）。`,
};

export const ADMIN_HELP = `【管理メニュー】
契約登録 法人名
→ 契約をつくり、代表者さま用の招待を出す
契約一覧
→ 新しい順に20件
代表者招待 契約番号
→ 代表者さま用の招待を出し直す`;

const STATUS_LABEL = { active: '利用中', paused: '停止中', canceled: '解約' };

// 会員のメニュー（ボタンは postback で、data は m=〇〇）
const MEMBER_WORDS = {
  ジョブメドレー管理: 'jobmedley',
  相談する: 'consult',
  会員ページ: 'mypage',
  '契約・担当者': 'contract',
  担当者を招待: 'invite',
  担当者の一覧: 'members',
  担当者一覧: 'members',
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
      ? [postback('担当者を招待', 'invite'), postback('担当者の一覧', 'members')]
      : [postback('担当者の一覧', 'members')];
  return buttons('契約・担当者', `${member.organization_name}\n${ROLE_LABEL[member.role]}として登録されています。`, actions);
}

/** 招待を作ったときの返事：［LINEで送る］ボタンと、転送・コピー用の案内文 */
export function inviteMessages({ invite, organizationName, baseUrl, intro }) {
  const share = inviteShareText({
    role: invite.role,
    organizationName,
    url: invitePageUrl(baseUrl, invite.code),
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

function isAdmin(userId, env) {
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

/** 会員用のリッチメニューに切り替える（MEMBER_RICHMENU_ID があるときだけ。失敗しても登録は止めない） */
async function showMemberMenu(userId, ctx) {
  const richMenuId = ctx.env.MEMBER_RICHMENU_ID;
  if (!richMenuId) return;
  try {
    await ctx.line.linkRichMenu(userId, richMenuId);
  } catch (err) {
    ctx.log(err);
  }
}

async function ownerInviteMessages(org, userId, ctx) {
  const invite = await createInvite(ctx.db, { organizationId: org.id, role: 'owner', createdBy: userId });
  return inviteMessages({
    invite,
    organizationName: org.name,
    baseUrl: ctx.baseUrl,
    intro: `契約#${org.id}「${org.name}」の代表者さま用の招待です（${formatExpiry(invite.expires_at)}まで）。`,
  });
}

async function adminCommand(t, userId, ctx) {
  if (t === '管理' || t === '管理メニュー') return [text(ADMIN_HELP)];

  const register = t.match(/^契約登録(.*)$/s);
  if (register) {
    const name = register[1].trim().slice(0, 100);
    if (!name) return [text('法人名を続けて送ってください。\n例：契約登録 株式会社〇〇')];
    const org = await createOrganization(ctx.db, name);
    return [text(`契約#${org.id}「${org.name}」を登録しました。`), ...(await ownerInviteMessages(org, userId, ctx))];
  }

  if (t === '契約一覧') {
    const orgs = await listOrganizations(ctx.db);
    if (orgs.length === 0) return [text('まだ契約はありません。')];
    const lines = orgs.map(
      (o) => `#${o.id} ${o.name}（${STATUS_LABEL[o.status] ?? o.status}）代表者${o.owners}・担当者${o.staff}`,
    );
    return [text(`【契約一覧】新しい順\n${lines.join('\n')}`)];
  }

  const reissue = t.match(/^代表者招待\s*#?(\d+)$/);
  if (reissue) {
    const org = await findOrganization(ctx.db, Number(reissue[1]));
    if (!org) return [text(`契約#${reissue[1]}は見つかりませんでした。「契約一覧」で番号を確認してください。`)];
    return ownerInviteMessages(org, userId, ctx);
  }

  return null;
}

async function redeem(code, userId, ctx) {
  if (!code) return [text(TEXTS.codeNotFound)];
  const invite = await findInvite(ctx.db, code);
  if (!invite) return [text(TEXTS.codeNotFound)];

  const member = await findMember(ctx.db, userId);
  if (member) {
    const same = member.organization_id === invite.organization_id;
    return [text(same ? TEXTS.alreadyMember(member) : TEXTS.otherContract)];
  }
  if (invite.used_at) return [text(TEXTS.codeUsed)];
  if (invite.expired) return [text(TEXTS.codeExpired)];
  if (invite.organization_status === 'canceled') return [text(TEXTS.contractEnded)];

  const done = await redeemInvite(ctx.db, { code, userId, displayName: await profileName(userId, ctx) });
  if (!done) return [text(TEXTS.error)];
  await showMemberMenu(userId, ctx);
  return [text(TEXTS.registered(invite.organization_name, done.role))];
}

async function memberAction(action, member, userId, ctx) {
  if (member.organization_status === 'canceled') return [text(TEXTS.contractEnded)];
  switch (action) {
    case 'menu':
      return [memberMenuMessage()];
    case 'contract':
      return [contractMenu(member)];
    case 'invite': {
      if (member.role !== 'owner') return [text(TEXTS.ownerOnly)];
      const invite = await createInvite(ctx.db, {
        organizationId: member.organization_id,
        role: 'staff',
        createdBy: userId,
      });
      return inviteMessages({
        invite,
        organizationName: member.organization_name,
        baseUrl: ctx.baseUrl,
        intro: `担当者の招待をつくりました（${formatExpiry(invite.expires_at)}まで）。`,
      });
    }
    case 'members': {
      const rows = await listMembers(ctx.db, member.organization_id);
      const lines = rows.map((r) => `${ROLE_LABEL[r.role]}：${r.display_name ?? '（名前なし）'}`);
      return [text(`「${member.organization_name}」の登録者\n${lines.join('\n')}`)];
    }
    case 'consult':
      return [text(TEXTS.consult)];
    case 'jobmedley':
    case 'mypage':
      return [text(TEXTS.preparing)];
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

  if (db) {
    const parsed = parseInviteCode(t);
    if (parsed) return redeem(parsed.code, userId, ctx);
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
  }

  if (isMenu) return [menuMessage()];
  return keywordReply(t, ctx.env);
}

async function onPostback(userId, data, ctx) {
  if (!userId || !ctx.db) return null;
  const action = new URLSearchParams(data ?? '').get('m');
  if (!action) return null;
  const member = await findMember(ctx.db, userId);
  if (!member) return [text(TEXTS.notMember)];
  return memberAction(action, member, userId, ctx);
}

async function onFollow(userId, ctx) {
  await recordFollow(ctx.db, userId, await profileName(userId, ctx));
  if (await findMember(ctx.db, userId)) await showMemberMenu(userId, ctx);
}

/**
 * @param {object} event LINEのWebhookイベント
 * @param {{ env: object, db: object | null, line: object, log: Function, baseUrl: string }} ctx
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
