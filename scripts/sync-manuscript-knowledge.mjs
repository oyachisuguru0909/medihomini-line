// 原稿作成ツール（Manuscript Studio）のジョブメドレー用の知識を、頭脳にそのまま写す。
// 使い方: node scripts/sync-manuscript-knowledge.mjs <ManuscriptStudio.jsx のパス> [コミットID]
// ツール側の知識を直したら、これを実行し直して lib/brain/knowledge/jobmedley.js を作り直す（手で直さない）。
import { readFile, writeFile } from 'node:fs/promises';

const NAMES = [
  'DECORATION_TYPES', // 装飾型22種
  'COLOR_THEMES', // カラーテーマ24種
  'CLOSING_PATTERNS', // クロージング文体5型
  'EMOJI_STRATEGIES', // 絵文字戦略
  'FIELD_SPEC', // 管理画面の12項目の仕様
  'JOBMEDLEY_WRITING_RULES', // 絶対ルール（校正規約）
  'JOBMEDLEY_STRUCTURE_TEMPLATE', // 構成テンプレート
];

/** const NAME = `...`; の中身を取り出す（${} の差し込みがないことも確かめる） */
export function extractTemplate(src, name) {
  const head = `const ${name} = \``;
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`${name} が見つかりません`);
  let i = start + head.length;
  let out = '';
  for (; i < src.length; i += 1) {
    const c = src[i];
    if (c === '\\') {
      out += src[i + 1] === '`' || src[i + 1] === '\\' || src[i + 1] === '$' ? src[i + 1] : c + src[i + 1];
      i += 1;
      continue;
    }
    if (c === '$' && src[i + 1] === '{') throw new Error(`${name} に差し込み（\${…}）があります。写し方を見直してください`);
    if (c === '`') return out;
    out += c;
  }
  throw new Error(`${name} の終わりが見つかりません`);
}

const [, , path, commit = 'unknown'] = process.argv;
if (!path) {
  console.error('使い方: node scripts/sync-manuscript-knowledge.mjs <ManuscriptStudio.jsx のパス> [コミットID]');
  process.exit(1);
}
const src = await readFile(path, 'utf8');
const lines = [
  '// 自動生成（scripts/sync-manuscript-knowledge.mjs）。手で直さない。',
  `// 元: oyachisuguru0909/manuscript-studio の components/ManuscriptStudio.jsx（コミット ${commit}）`,
  '// ツールの知識を直したら、スクリプトを実行し直してこのファイルを作り直す。',
  '',
  `export const SOURCE = ${JSON.stringify({ repo: 'oyachisuguru0909/manuscript-studio', file: 'components/ManuscriptStudio.jsx', commit })};`,
  '',
];
for (const name of NAMES) lines.push(`export const ${name} = ${JSON.stringify(extractTemplate(src, name))};`, '');
await writeFile(new URL('../lib/brain/knowledge/jobmedley.js', import.meta.url), lines.join('\n'));
console.log(`写しました: ${NAMES.join(', ')}（コミット ${commit}）`);
