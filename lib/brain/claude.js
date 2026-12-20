// Claude API（Messages API）の呼び出し。SDKは使わず、HTTPで直接呼ぶ。
// - effort は output_config.effort で渡す（Opus 5.5 は考える量を effort で決める。thinking は常にオン）
// - 長い仕事（原稿など）は stream: true で受け取る（途中で接続が切られにくい）
// - 混雑（429・529・5xx）は少し待って送り直す
// - 出力が上限で切れた（stop_reason: max_tokens）・断られた（refusal）は、失敗として返す
// - 最大品質の仕事（原稿・改善案）は Message Batches API に出す（関数の時間制限を受けず、料金は半額。多くは1時間以内に終わる）
export const API_URL = 'https://api.anthropic.com/v1/messages';
export const BATCH_URL = 'https://api.anthropic.com/v1/messages/batches';
export const ANTHROPIC_VERSION = '2026-10-21';
const RETRY_WAITS_MS = [2000, 8000, 20000];

export class ClaudeError extends Error {
  constructor(message, { status = null, type = null, retryable = false } = {}) {
    super(message);
    this.name = 'ClaudeError';
    this.status = status;
    this.type = type;
    this.retryable = retryable;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function finish({ text, stopReason, usage, model }) {
  if (stopReason === 'max_tokens') {
    throw new ClaudeError('出力が上限で切れました（max_tokens）', { type: 'truncated' });
  }
  if (stopReason === 'refusal') throw new ClaudeError('依頼が断られました（refusal）', { type: 'refusal' });
  return { text, stopReason, usage, model };
}

/** できあがったメッセージから本文だけを取り出す（考えた部分は捨てる）。切れた・断られたは失敗にする */
export function messageResult(message) {
  const text = (message?.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  return finish({ text, stopReason: message?.stop_reason, usage: message?.usage ?? {}, model: message?.model });
}

async function readJson(res) {
  return messageResult(await res.json());
}

/** Messages API に渡す中身（バッチでもそのまま使う） */
export function messageParams({ model, effort, maxTokens, system, messages }) {
  return {
    model,
    max_tokens: maxTokens,
    ...(system ? { system } : {}),
    messages,
    ...(effort ? { output_config: { effort } } : {}),
  };
}

/** server-sent events を読み、本文（text_delta）だけをつなげる。考えている部分（thinking）は捨てる */
async function readStream(res) {
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let stopReason = null;
  let model = null;
  const usage = {};
  const handle = (block) => {
    const data = block
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n');
    if (!data) return;
    const ev = JSON.parse(data);
    if (ev.type === 'message_start') {
      model = ev.message?.model ?? null;
      Object.assign(usage, ev.message?.usage ?? {});
    } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
      text += ev.delta.text;
    } else if (ev.type === 'message_delta') {
      stopReason = ev.delta?.stop_reason ?? stopReason;
      Object.assign(usage, ev.usage ?? {});
    } else if (ev.type === 'error') {
      const type = ev.error?.type ?? 'error';
      throw new ClaudeError(`Claude APIの途中でエラー: ${type} ${ev.error?.message ?? ''}`, {
        type,
        retryable: type === 'overloaded_error' || type === 'api_error',
      });
    }
  };
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let cut;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      handle(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 2);
    }
  }
  if (buffer.trim()) handle(buffer);
  return finish({ text, stopReason, usage, model });
}

/**
 * Claudeに1回聞く。
 * @param {{ apiKey: string, model: string, effort?: string, maxTokens: number, system?: string | object[],
 *   messages: object[], stream?: boolean, fetchImpl?: Function, sleep?: Function, retries?: number, signal?: AbortSignal }} opts
 * @returns {Promise<{ text: string, stopReason: string, usage: object, model: string }>}
 */
export async function callClaude({ apiKey, model, effort, maxTokens, system, messages, stream = false, fetchImpl = fetch, sleep = defaultSleep, retries = RETRY_WAITS_MS.length, signal }) {
  if (!apiKey) throw new ClaudeError('ANTHROPIC_API_KEY が設定されていません', { type: 'not_configured' });
  const body = { ...messageParams({ model, effort, maxTokens, system, messages }), ...(stream ? { stream: true } : {}) };
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetchImpl(API_URL, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (res.ok) return stream ? readStream(res) : readJson(res);
    const err = await res.json().catch(() => ({}));
    const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
    if (!retryable || attempt >= retries) {
      throw new ClaudeError(`Claude APIのエラー: ${res.status} ${err?.error?.type ?? ''} ${err?.error?.message ?? ''}`.trim(), {
        status: res.status,
        type: err?.error?.type ?? null,
        retryable,
      });
    }
    const after = Number(res.headers.get('retry-after'));
    await sleep(after > 0 ? after * 1000 : RETRY_WAITS_MS[Math.min(attempt, RETRY_WAITS_MS.length - 1)]);
  }
}

/** API を呼ぶ（混雑は少し待って送り直す）。ok なら Response を返す */
async function request(url, { apiKey, method = 'GET', body, fetchImpl = fetch, sleep = defaultSleep, retries = RETRY_WAITS_MS.length }) {
  if (!apiKey) throw new ClaudeError('ANTHROPIC_API_KEY が設定されていません', { type: 'not_configured' });
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetchImpl(url, {
      method,
      headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.ok) return res;
    const err = await res.json().catch(() => ({}));
    const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
    if (!retryable || attempt >= retries) {
      throw new ClaudeError(`Claude APIのエラー: ${res.status} ${err?.error?.type ?? ''} ${err?.error?.message ?? ''}`.trim(), {
        status: res.status,
        type: err?.error?.type ?? null,
        retryable,
      });
    }
    const after = Number(res.headers.get('retry-after'));
    await sleep(after > 0 ? after * 1000 : RETRY_WAITS_MS[Math.min(attempt, RETRY_WAITS_MS.length - 1)]);
  }
}

const CUSTOM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * バッチを出す。requests: [{ customId, params }]（params は messageParams の形）
 * @returns {Promise<{ id: string, processing_status: string }>}
 */
export async function createBatch({ apiKey, requests, fetchImpl, sleep }) {
  for (const r of requests) if (!CUSTOM_ID_RE.test(r.customId)) throw new Error(`custom_id の形が正しくありません: ${r.customId}`);
  const res = await request(BATCH_URL, {
    apiKey,
    method: 'POST',
    body: { requests: requests.map((r) => ({ custom_id: r.customId, params: r.params })) },
    fetchImpl,
    sleep,
  });
  return res.json();
}

/** バッチの状態（processing_status が ended なら結果を受け取れる） */
export async function getBatch({ apiKey, id, fetchImpl, sleep }) {
  const res = await request(`${BATCH_URL}/${encodeURIComponent(id)}`, { apiKey, fetchImpl, sleep });
  return res.json();
}

/** バッチの結果（1行に1つのJSON）→ [{ custom_id, result: { type, message?, error? } }] */
export async function getBatchResults({ apiKey, id, fetchImpl, sleep }) {
  const res = await request(`${BATCH_URL}/${encodeURIComponent(id)}/results`, { apiKey, fetchImpl, sleep });
  return (await res.text())
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}
