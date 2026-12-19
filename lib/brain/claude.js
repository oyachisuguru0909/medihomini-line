// Claude API（Messages API）の呼び出し。SDKは使わず、HTTPで直接呼ぶ。
// - effort は output_config.effort で渡す（Opus 5.5 は考える量を effort で決める。thinking は常にオン）
// - 長い仕事（原稿など）は stream: true で受け取る（途中で接続が切られにくい）
// - 混雑（429・529・5xx）は少し待って送り直す
// - 出力が上限で切れた（stop_reason: max_tokens）・断られた（refusal）は、失敗として返す
export const API_URL = 'https://api.anthropic.com/v1/messages';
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

async function readJson(res) {
  const body = await res.json();
  const text = (body.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  return finish({ text, stopReason: body.stop_reason, usage: body.usage ?? {}, model: body.model });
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
  const body = {
    model,
    max_tokens: maxTokens,
    ...(system ? { system } : {}),
    messages,
    ...(effort ? { output_config: { effort } } : {}),
    ...(stream ? { stream: true } : {}),
  };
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
