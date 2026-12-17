import { randomInt } from 'node:crypto';

// 招待コード：8文字。見間違えやすい I・L・O・0・1 は使わない
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;
export const CODE_PREFIX = '招待コード';
const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);
const DASHES = /[\s\-‐‑‒–—―−ー]/g;

export const ROLE_LABEL = { owner: '代表者', staff: '担当者' };

const DIGITS = CODE_ALPHABET.replace(/[A-Z]/g, '');

/** 必ず数字を1つ以上ふくめる（英単語をコードと見まちがえないため） */
export function generateCode(rand = randomInt) {
  const chars = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[rand(CODE_ALPHABET.length)]);
  if (!chars.some((c) => DIGITS.includes(c))) chars[rand(CODE_LENGTH)] = DIGITS[rand(DIGITS.length)];
  return chars.join('');
}

/** 表示用：ABCD-EFGH */
export const formatCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;

/**
 * 送られた文字から招待コードを取り出す。
 * 全角・小文字・ハイフンの有無・「招待コード：」付きでも読める。
 * 「招待コード」を付けずにコードだけ送られたときは、数字をふくむものだけをコードとみなす。
 * @returns {{ code: string | null } | null} 招待コードの入力でなければ null。
 *   「招待コード」で始まるのにコードの形でなければ { code: null }。
 */
export function parseInviteCode(text) {
  let t = String(text ?? '').normalize('NFKC').trim();
  const hasPrefix = t.startsWith(CODE_PREFIX);
  if (hasPrefix) t = t.slice(CODE_PREFIX.length).replace(/^[\s:]+/, '');
  t = t.toUpperCase().replace(DASHES, '');
  if (CODE_RE.test(t) && (hasPrefix || /[2-9]/.test(t))) return { code: t };
  return hasPrefix ? { code: null } : null;
}

const enc = encodeURIComponent;

/** 友だち追加の画面（友だちなら、そのままトークが開く） */
export const addFriendUrl = (basicId) => `https://line.me/R/ti/p/${enc(basicId)}`;

/** トークを開き、「招待コード ABCD-EFGH」を入力した状態にする（スマホのLINEのみ） */
export const registerUrl = (basicId, code) =>
  `https://line.me/R/oaMessage/${enc(basicId)}/?${enc(`${CODE_PREFIX} ${formatCode(code)}`)}`;

/** 送り先を選んで文を送る画面（スマホのLINEのみ） */
export const shareUrl = (text) => `https://line.me/R/share?text=${enc(text)}`;

export const invitePageUrl = (baseUrl, code) => `${baseUrl}/i/${code}`;

const expiryFormat = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  month: 'long',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** 期限の表示：12月24日 20:25 */
export const formatExpiry = (date) => expiryFormat.format(new Date(date));

/** 代表者さま・担当者さまに転送してもらう案内文 */
export function inviteShareText({ role, organizationName, url, expiry }) {
  const label = ROLE_LABEL[role];
  return `メディホー mini｜${label}登録のご案内
「${organizationName}」の${label}として登録できます。
スマホで次のリンクを開いてください（${expiry}まで）。
${url}`;
}
