import { randomBytes } from 'node:crypto';

// 招待は「リンクを開いて［登録する］を押すだけ」。会員にコードを見せたり打たせたりしない（本人決定）。
// リンクの中にだけ、推測できない合言葉（22文字）を入れる。

export const ROLE_LABEL = { owner: '代表者', staff: '担当者' };

/** 招待リンクに入れる合言葉（URLにそのまま使える文字だけ） */
export const generateToken = () => randomBytes(16).toString('base64url');

export const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

const enc = encodeURIComponent;

/** 招待リンク：LINEの中で登録ページ（LIFF）が開く */
export const inviteUrl = (liffId, token) => `https://liff.line.me/${liffId}?t=${enc(token)}`;

/** 送り先を選んで文を送る画面（スマホのLINEのみ） */
export const shareUrl = (text) => `https://line.me/R/share?text=${enc(text)}`;

/** このLINE公式アカウントのトーク（友だちでなければ友だち追加の画面） */
export const chatUrl = (basicId) => `https://line.me/R/ti/p/${enc(basicId)}`;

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
次のリンクを開いて［登録する］を押してください（${expiry}まで）。
${url}`;
}
