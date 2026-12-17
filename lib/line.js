import { createHmac, timingSafeEqual } from 'node:crypto';

const REPLY_ENDPOINT = 'https://api.line.me/v2/bot/message/reply';

/**
 * LINEから届いたリクエストが本物かを、署名（x-line-signature）で確かめる。
 * @param {string} rawBody 受け取ったままの本文
 * @param {string | null} signature x-line-signature ヘッダーの値
 * @param {string} channelSecret チャネルシークレット
 * @returns {boolean}
 */
export function verifySignature(rawBody, signature, channelSecret) {
  if (!signature || !channelSecret) return false;
  const expected = createHmac('sha256', channelSecret).update(rawBody).digest();
  let received;
  try {
    received = Buffer.from(signature, 'base64');
  } catch {
    return false;
  }
  if (received.length !== expected.length) return false;
  return timingSafeEqual(received, expected);
}

/**
 * 応答メッセージ（reply）を送る。ボタン直後の返事はLINEの通数に入らない。
 * @param {string} replyToken
 * @param {object[]} messages 最大5件
 * @param {string} accessToken チャネルアクセストークン
 * @param {typeof fetch} fetchImpl
 */
export async function replyMessage(replyToken, messages, accessToken, fetchImpl = fetch) {
  const res = await fetchImpl(REPLY_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ replyToken, messages: messages.slice(0, 5) }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`LINE reply failed: ${res.status} ${detail}`);
  }
}

const API = 'https://api.line.me/v2/bot';

async function callApi(method, path, accessToken, fetchImpl) {
  const res = await fetchImpl(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`LINE ${method} ${path} failed: ${res.status} ${detail}`);
  }
  return res;
}

/** 友だちのプロフィール（表示名など） */
export async function getProfile(userId, accessToken, fetchImpl = fetch) {
  const res = await callApi('GET', `/profile/${encodeURIComponent(userId)}`, accessToken, fetchImpl);
  return res.json();
}

/** このLINE公式アカウントの情報（basicId＝@から始まるID、表示名） */
export async function getBotInfo(accessToken, fetchImpl = fetch) {
  const res = await callApi('GET', '/info', accessToken, fetchImpl);
  return res.json();
}

/** プッシュメッセージ（返信ではないので、LINEの月の通数に入る） */
export async function pushMessage(userId, messages, accessToken, fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/message/push`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ to: userId, messages: messages.slice(0, 5) }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`LINE push failed: ${res.status} ${detail}`);
  }
}

/**
 * 登録ページ（LIFF）から届いたIDトークンが本物かを、LINEに確かめてもらう。
 * 本物なら中身（sub＝ユーザーID、name＝表示名）を返す。違えば null。
 * LINEログインのチャネルがMessaging APIと同じプロバイダー（株式会社OMINAS）なら、sub はトークのユーザーIDと同じ。
 */
export async function verifyIdToken(idToken, channelId, fetchImpl = fetch) {
  const res = await fetchImpl('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: channelId }).toString(),
  });
  if (!res.ok) return null;
  const claims = await res.json().catch(() => null);
  if (!claims?.sub || String(claims.aud) !== String(channelId)) return null;
  return claims;
}

/** その人にだけ、指定のリッチメニュー（会員用など）を出す */
export async function linkRichMenu(userId, richMenuId, accessToken, fetchImpl = fetch) {
  const path = `/user/${encodeURIComponent(userId)}/richmenu/${encodeURIComponent(richMenuId)}`;
  await callApi('POST', path, accessToken, fetchImpl);
}
