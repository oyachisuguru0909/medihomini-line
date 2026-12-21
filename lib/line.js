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

/** 「入力中」のアニメーションを出す（相手がトーク画面を見ているときだけ。返事を送ると消える）。seconds は5〜60の5の倍数 */
export async function startLoading(userId, seconds, accessToken, fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/chat/loading/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ chatId: userId, loadingSeconds: seconds }),
  });
  if (!res.ok) throw new Error(`LINE loading failed: ${res.status}`);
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

async function callJson(method, url, body, accessToken, fetchImpl) {
  const res = await fetchImpl(url, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`LINE ${method} ${url} failed: ${res.status} ${detail}`);
  }
  return res;
}

/** リッチメニューをつくる（画像はこのあと uploadRichMenuImage で付ける）。richMenuId を返す */
export async function createRichMenu(definition, accessToken, fetchImpl = fetch) {
  const res = await callJson('POST', `${API}/richmenu`, definition, accessToken, fetchImpl);
  return (await res.json()).richMenuId;
}

/** リッチメニューに画像を付ける（画像の送り先は api-data.line.me） */
export async function uploadRichMenuImage(richMenuId, bytes, contentType, accessToken, fetchImpl = fetch) {
  const url = `https://api-data.line.me/v2/bot/richmenu/${encodeURIComponent(richMenuId)}/content`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': contentType, Authorization: `Bearer ${accessToken}` },
    body: bytes,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`LINE upload rich menu image failed: ${res.status} ${detail}`);
  }
}

/** リッチメニューがLINEに残っているか */
export async function richMenuExists(richMenuId, accessToken, fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/richmenu/${encodeURIComponent(richMenuId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`LINE get rich menu failed: ${res.status}`);
  return true;
}

export async function deleteRichMenu(richMenuId, accessToken, fetchImpl = fetch) {
  await callApi('DELETE', `/richmenu/${encodeURIComponent(richMenuId)}`, accessToken, fetchImpl);
}

/** 複数の人にまとめてリッチメニューを出す（1回500人まで） */
export async function bulkLinkRichMenu(richMenuId, userIds, accessToken, fetchImpl = fetch) {
  for (let i = 0; i < userIds.length; i += 500) {
    const chunk = userIds.slice(i, i + 500);
    await callJson('POST', `${API}/richmenu/bulk/link`, { richMenuId, userIds: chunk }, accessToken, fetchImpl);
  }
}

/** その人に付けたリッチメニューを外す（契約前のメニューに戻る） */
export async function unlinkRichMenu(userId, accessToken, fetchImpl = fetch) {
  await callApi('DELETE', `/user/${encodeURIComponent(userId)}/richmenu`, accessToken, fetchImpl);
}

/** その人にだけ、指定のリッチメニュー（会員用など）を出す */
export async function linkRichMenu(userId, richMenuId, accessToken, fetchImpl = fetch) {
  const path = `/user/${encodeURIComponent(userId)}/richmenu/${encodeURIComponent(richMenuId)}`;
  await callApi('POST', path, accessToken, fetchImpl);
}
