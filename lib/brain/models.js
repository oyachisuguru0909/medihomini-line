// 頭脳のモデルと設定。切り替えるときは、ここか環境変数だけを変える。
// - creative … 原稿の作成・修正、改善案・見直し案、スカウトの作戦、審査落ちの直し、月報の課題と目標（Opusの最大品質が必須）
// - scoutWriting … スカウトの1通ずつの書き分け（Opusの1段軽い設定）
// - chat … 受付・確認・相談への返事（Sonnet）
// 環境変数で上書きできる: BRAIN_CREATIVE_MODEL / BRAIN_CREATIVE_EFFORT / BRAIN_CREATIVE_MAX_TOKENS など。
export const BRAIN_TASKS = {
  creative: { model: 'claude-opus-5-5', effort: 'max', maxTokens: 128000 }, // maxは考える量が多いので、出力の上限はOpus 5.5の最大（128K）にする
  scoutWriting: { model: 'claude-opus-5-5', effort: 'high', maxTokens: 16000 },
  chat: { model: 'claude-sonnet-5-5', effort: 'medium', maxTokens: 4000 },
};

const envKey = (task) => task.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();

/** 仕事の種類ごとのモデル・effort・出力の上限 */
export function taskConfig(task, env = {}) {
  const base = BRAIN_TASKS[task];
  if (!base) throw new Error(`頭脳の仕事の種類がわかりません: ${task}`);
  const key = envKey(task);
  return {
    model: env[`BRAIN_${key}_MODEL`] || base.model,
    effort: env[`BRAIN_${key}_EFFORT`] || base.effort,
    maxTokens: Number(env[`BRAIN_${key}_MAX_TOKENS`]) || base.maxTokens,
  };
}
