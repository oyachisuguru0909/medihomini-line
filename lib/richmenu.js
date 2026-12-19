// 会員用リッチメニュー。画像は assets/richmenu-member.png（scripts/make_richmenu_image.py でつくる）。
// 本番デプロイのたびに ensureMemberRichMenu が、画像かボタンの中身が変わったときだけ新しく登録し、
// 会員全員に切り替えて、古いものを消す。IDはデータベースの settings に残す。
import { createHash } from 'node:crypto';
import {
  createRichMenu,
  uploadRichMenuImage,
  richMenuExists,
  deleteRichMenu,
  bulkLinkRichMenu,
} from './line.js';
import { getSetting, setSetting, listMemberUserIds } from './store.js';

export const MEMBER_MENU_SETTING = 'member_richmenu';

// 画像の並び（左上・右上・左下・右下）と同じ順。押すと postback の m=〇〇 が届く（lib/handler.js）
export const MEMBER_AREAS = [
  { action: 'jobmedley', label: 'ジョブメドレー管理' },
  { action: 'consult', label: '相談する' },
  { action: 'mypage', label: '会員ページ' },
  { action: 'contract', label: '契約・担当者' },
];

export function memberRichMenuDefinition() {
  const width = 2500;
  const height = 1686;
  const w = width / 2;
  const h = height / 2;
  const corners = [
    [0, 0],
    [w, 0],
    [0, h],
    [w, h],
  ];
  return {
    size: { width, height },
    selected: true,
    name: 'メディホー mini 会員メニュー',
    chatBarText: 'メニュー',
    areas: MEMBER_AREAS.map((area, i) => ({
      bounds: { x: corners[i][0], y: corners[i][1], width: w, height: h },
      action: { type: 'postback', label: area.label, data: `m=${area.action}`, displayText: area.label },
    })),
  };
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** 画像とボタンの中身から決まる印（どちらかが変われば変わる） */
export const menuFingerprint = (definition, image) => sha256(`${sha256(JSON.stringify(definition))}:${sha256(image)}`);

/**
 * 会員用リッチメニューを最新にする。
 * @returns {Promise<{ richMenuId: string, created: boolean, linked: number }>}
 */
export async function ensureMemberRichMenu(db, { accessToken, image, contentType = 'image/png', fetchImpl = fetch, log = () => {} }) {
  const definition = memberRichMenuDefinition();
  const fingerprint = menuFingerprint(definition, image);
  const current = await getSetting(db, MEMBER_MENU_SETTING);

  if (current?.fingerprint === fingerprint && (await richMenuExists(current.richMenuId, accessToken, fetchImpl))) {
    return { richMenuId: current.richMenuId, created: false, linked: 0 };
  }

  const richMenuId = await createRichMenu(definition, accessToken, fetchImpl);
  try {
    await uploadRichMenuImage(richMenuId, image, contentType, accessToken, fetchImpl);
  } catch (err) {
    await deleteRichMenu(richMenuId, accessToken, fetchImpl).catch(log); // 画像なしのメニューを残さない
    throw err;
  }
  await setSetting(db, MEMBER_MENU_SETTING, { richMenuId, fingerprint });
  resetMemberRichMenuCache();

  const members = await listMemberUserIds(db);
  if (members.length) await bulkLinkRichMenu(richMenuId, members, accessToken, fetchImpl);

  if (current?.richMenuId && current.richMenuId !== richMenuId) {
    await deleteRichMenu(current.richMenuId, accessToken, fetchImpl).catch(log);
  }
  return { richMenuId, created: true, linked: members.length };
}

const CACHE_MS = 5 * 60 * 1000;
let cache = null;

export function resetMemberRichMenuCache() {
  cache = null;
}

/** 会員用リッチメニューのID。環境変数 MEMBER_RICHMENU_ID があればそれを優先（ふだんはデータベースから） */
export async function getMemberRichMenuId(db, env) {
  if (env.MEMBER_RICHMENU_ID) return env.MEMBER_RICHMENU_ID;
  if (!db) return null;
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.id;
  const setting = await getSetting(db, MEMBER_MENU_SETTING);
  cache = { at: Date.now(), id: setting?.richMenuId ?? null };
  return cache.id;
}
