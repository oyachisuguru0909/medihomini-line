// 頭脳：ジョブメドレーの原稿（管理画面の12項目）をつくる・直す。
// 書き方の知識は、原稿作成ツール（Manuscript Studio）のものをそのまま使う（lib/brain/knowledge/jobmedley.js）。
// そのうえで、メディホー mini の決まり（実際のスタッフの声だけ・事実だけ・OPEN前の見せ方など）を上書きで足す。
import * as K from './knowledge/jobmedley.js';
import { callClaude, messageParams } from './claude.js';
import { taskConfig } from './models.js';
import { seasonNote } from '../metrics.js';
import { jstToday } from '../weeks.js';

/** 管理画面の12項目（この順で出力させる） */
export const FIELDS = [
  { key: 'title', label: '訴求文タイトル', required: true },
  { key: 'appeal', label: '訴求文', required: true },
  { key: 'duties', label: '仕事内容', required: true },
  { key: 'salaryNote', label: '給与の備考' },
  { key: 'benefits', label: '待遇' },
  { key: 'training', label: '教育体制・研修' },
  { key: 'hours', label: '勤務時間・休憩時間', required: true },
  { key: 'holidays', label: '休日', required: true },
  { key: 'longLeave', label: '長期休暇・特別休暇' },
  { key: 'requirements', label: '応募要件', required: true },
  { key: 'welcome', label: '歓迎要件' },
  { key: 'selection', label: '選考プロセス', required: true },
];

// 見出しの言い換え（ツールの書き方の揺れを吸収する）
const LABEL_ALIASES = {
  給与備考: 'salaryNote',
  給与: 'salaryNote',
  待遇福利厚生: 'benefits',
  福利厚生: 'benefits',
  教育体制: 'training',
  研修: 'training',
  勤務時間: 'hours',
  長期休暇: 'longLeave',
  特別休暇: 'longLeave',
};
const normalizeLabel = (label) => label.replace(/[\s・／/（）()]/g, '');
const KEY_BY_LABEL = Object.fromEntries([
  ...FIELDS.map((f) => [normalizeLabel(f.label), f.key]),
  ...Object.entries(LABEL_ALIASES).map(([l, k]) => [normalizeLabel(l), k]),
]);

const RULE = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';
const UNKNOWN = '（要確認）';

const KNOWLEDGE = [
  K.DECORATION_TYPES,
  K.COLOR_THEMES,
  K.CLOSING_PATTERNS,
  K.EMOJI_STRATEGIES,
  K.FIELD_SPEC,
  K.JOBMEDLEY_WRITING_RULES,
  K.JOBMEDLEY_STRUCTURE_TEMPLATE,
].join('\n');

export const OVERRIDES = `${RULE}
【メディホー mini の上書きルール（上のナレッジより優先する）】
${RULE}
★ 事実だけを書く：給与・休日・手当・制度・数字・実績は、入力にあるものだけを使う。盛らない・作らない。
   入力にない項目は「${UNKNOWN}」と書く（会員に確かめてから反映するため）。
★ スタッフの声：入力の【スタッフの声】にある実際の声だけを使う。言い回しを整えるのはよいが、中身と属性（イニシャル・年代・職種・勤続年数）は変えない。
   【スタッフの声】が「なし」のときは、スタッフの声のセクションを入れない。ナレッジの「必ず2名分」「年齢はランダムに生成」は使わない（作った声を載せると、実際と違う表示になるため）。
★ 新規オープン前（【オープン前】が「はい」）：スタッフの声のセクションは入れない。代わりに「○○年○月OPEN｜○○のオープニングスタッフ」のように時期を区切って訴求し、ゼロから一緒に職場の雰囲気やルールをつくれることを伝える。
★ 1日のスケジュール：入力の勤務時間に合う時刻で「1日の流れ（例）」として訴求文に入れる。休憩も入れる。勤務時間が入力にないときは、時刻を作らず「${UNKNOWN}」とする。仕事内容には入れない。
★ 性別・年齢を限定する表現は使わない（法律で認められた例外を除く）。
★ 訴求文タイトルは、【掲載中のほかの求人のタイトル】と同じにしない（ジョブメドレーの決まり）。
★ チェックの記号は ✔ を使う（✅ は使わない）。`;

export const OUTPUT_FORMAT = `【出力フォーマット】
次の12項目を、この順番・この見出しで、すべて出力する。見出しの文字は変えない。
${FIELDS.map((f) => `${RULE}\n■ ${f.label}\n${RULE}\n（${f.key === 'appeal' ? '1行のHTML。タグの間・属性の間で改行しない。見た目の改行は<br>だけ' : '本文'}）`).join('\n\n')}

出力は原稿の本文だけ。前置きや説明は書かない。`;

/** システムプロンプト（知識の部分は毎回同じなので、キャッシュして安くする） */
export function manuscriptSystem({ decorationType = 'おまかせ（求人情報から最適な型を選ぶ）', colorTheme = 'おまかせ', closingType = 'おまかせ' } = {}) {
  return [
    {
      type: 'text',
      text: `あなたはジョブメドレー（医療・福祉・美容業界）専門の求人原稿ライターです。\n以下のナレッジを完全に理解し、それに従って原稿を生成してください。\n${KNOWLEDGE}`,
      cache_control: { type: 'ephemeral' },
    },
    {
      type: 'text',
      text: `${OVERRIDES}\n\n【生成時のルール】\n- 選択された装飾型：${decorationType}\n- 選択されたカラーテーマ：${colorTheme}\n- 選択されたクロージング文体：${closingType}\n- 具体的な数字を最大限活用\n- 敬体ベース\n- 絵文字装飾は「適度・シンプル」に。見出しに1つ、箇条書きは同じ記号で統一\n\n${OUTPUT_FORMAT}`,
    },
  ];
}

const or = (v) => (v === undefined || v === null || String(v).trim() === '' ? UNKNOWN : String(v).trim());

function staffVoicesText(input) {
  if (input.preOpening) return 'なし（新規オープン前のため、スタッフの声のセクションは入れない）';
  const voices = input.staffVoices ?? [];
  if (voices.length === 0) return 'なし（スタッフの声のセクションは入れない）';
  return voices
    .map((v, i) => {
      const who = `${v.initials ?? `スタッフ${i + 1}`}さん（${[v.ageBand, v.jobType, v.years ? `勤続${v.years}` : null].filter(Boolean).join('／')}）`;
      const qa = (v.qa ?? []).map((x) => `── ${x.q}\n${x.a}`).join('\n');
      return `${who}\n${qa}`;
    })
    .join('\n\n');
}

/** 求人の情報（事業所カルテ）から、頭脳に渡す依頼文をつくる */
export function manuscriptUserContent(input) {
  const opening = input.preOpening ? `はい（${or(input.openingDate)}にOPEN予定）` : 'いいえ';
  const others = (input.otherTitles ?? []).filter(Boolean);
  return `以下の求人情報から、ジョブメドレー管理画面の全12フィールドの原稿を新規作成してください。

【事業所名】${or(input.facilityName)}
【サービス種別】${or(input.serviceType)}
【勤務地】${or([input.prefecture, input.city].filter(Boolean).join(''))}
【オープン前】${opening}
【職種】${or(input.jobType)}
【雇用形態】${or(input.employmentType)}
【給与】${or(input.salary)}
【勤務時間】${or(input.workHours)}
【休日】${or(input.holidays)}
【業務内容】${or(input.duties)}
【応募資格】${or(input.requirements)}
【歓迎要件】${or(input.welcomed)}
【福利厚生】${or(input.benefits)}
【教育体制・研修】${or(input.training)}
【事業所の特徴・強み】${or(input.features)}
【ターゲット人材】${or(input.targetPersona)}
【スタッフの声】
${staffVoicesText(input)}
【掲載中のほかの求人のタイトル】${others.length ? `\n${others.map((t) => `・${t}`).join('\n')}` : 'なし'}
【その他メモ】${input.notes ? String(input.notes).trim() : 'なし'}`;
}

/** 出力（■見出しごとの区切り）を12項目に分ける */
export function parseManuscript(text) {
  const fields = {};
  const re = /━+\s*\n■\s*(.+?)\s*\n━+\s*\n([\s\S]*?)(?=\n━+\s*\n■|\s*$)/g;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    const key = KEY_BY_LABEL[normalizeLabel(m[1])];
    if (key && !(key in fields)) fields[key] = m[2].trim();
  }
  return fields;
}

/** 決まりに合わせて整える：✅ → ✔、訴求文は1行に */
export function tidyManuscript(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = String(v).replace(/✅/g, '✔');
  if (out.appeal) out.appeal = out.appeal.replace(/>\s*\n\s*</g, '><').replace(/\s*\n\s*/g, '');
  return out;
}

const STAFF_VOICE_RE = /スタッフの声|[A-Z]\.[A-Z]\s*さん/;
export const visibleText = (html) => String(html).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ');

/**
 * 決まりに合っているかを確かめる。
 * @returns {{ issues: {code: string, field?: string, message: string}[], needsConfirmation: string[] }}
 *   issues は反映の前に直すもの、needsConfirmation は会員に確かめる項目（「（要確認）」が入った項目）
 */
export function checkManuscript(fields, input = {}) {
  const issues = [];
  for (const f of FIELDS) {
    if (f.required && !fields[f.key]) issues.push({ code: 'missing', field: f.key, message: `「${f.label}」がありません` });
  }
  const appeal = fields.appeal ?? '';
  if (appeal && !/<[a-z][^>]*>/i.test(appeal)) issues.push({ code: 'appeal_not_html', field: 'appeal', message: '訴求文がHTMLになっていません' });
  if (/\n/.test(appeal)) issues.push({ code: 'appeal_multiline', field: 'appeal', message: '訴求文が1行になっていません' });
  if (/<script|<iframe|\son[a-z]+\s*=/i.test(appeal)) issues.push({ code: 'appeal_unsafe', field: 'appeal', message: '訴求文に使えないタグや属性があります' });
  const noVoices = input.preOpening || !(input.staffVoices ?? []).length;
  if (noVoices && STAFF_VOICE_RE.test(visibleText(appeal))) {
    issues.push({ code: 'staff_voice_not_allowed', field: 'appeal', message: '実際の声がないのに、スタッフの声が入っています' });
  }
  const title = (fields.title ?? '').trim();
  if (title && (input.otherTitles ?? []).some((t) => String(t).trim() === title)) {
    issues.push({ code: 'duplicate_title', field: 'title', message: '掲載中のほかの求人と同じタイトルです' });
  }
  if (Object.values(fields).some((v) => /✅/.test(v))) issues.push({ code: 'check_mark', message: '✅ が残っています（✔ にする）' });
  const needsConfirmation = FIELDS.filter((f) => (fields[f.key] ?? '').includes(UNKNOWN)).map((f) => f.key);
  return { issues, needsConfirmation };
}

/**
 * 原稿を新しくつくる（Opusの最大品質）。数分かかることがある。
 * @returns {Promise<{ fields: object, issues: object[], needsConfirmation: string[], usage: object, raw: string }>}
 */
export async function generateManuscript(input, { env = {}, fetchImpl = fetch, sleep, style } = {}) {
  const res = await callParams(manuscriptParams(input, { env, style }), { env, fetchImpl, sleep });
  return { ...finishManuscript(res.text, input), usage: res.usage, raw: res.text };
}

/** 原稿づくりの依頼の中身（Opusの最大品質）。バッチにもそのまま出せる */
export function manuscriptParams(input, { env = {}, style, effort } = {}) {
  const cfg = taskConfig('creative', env);
  return messageParams({
    model: cfg.model,
    effort: effort || cfg.effort,
    maxTokens: cfg.maxTokens,
    system: manuscriptSystem(style),
    messages: [{ role: 'user', content: manuscriptUserContent(input) }],
  });
}

/** 頭脳の答えを12項目にして、決まりに合っているか確かめる */
export function finishManuscript(text, input = {}) {
  const fields = tidyManuscript(parseManuscript(text));
  return { fields, ...checkManuscript(fields, input) };
}

/** 依頼の中身をそのまま（ストリームで）送る */
function callParams(params, { env, fetchImpl, sleep }) {
  return callClaude({
    apiKey: env.ANTHROPIC_API_KEY,
    model: params.model,
    effort: params.output_config?.effort,
    maxTokens: params.max_tokens,
    system: params.system,
    messages: params.messages,
    stream: true,
    fetchImpl,
    sleep,
  });
}

/** 12項目を見出しつきの文にする（直すときに頭脳へ渡す） */
export function formatManuscript(fields) {
  return FIELDS.map((f) => `${RULE}\n■ ${f.label}\n${RULE}\n${fields[f.key] ?? ''}`).join('\n\n');
}

/**
 * 1つの項目について、直し方の案を3つつくる（会員にボタンで選んでもらう）。
 * @returns {Promise<{ options: string[], usage: object, raw: string }>}
 */
export async function proposeFieldRevisions(fields, fieldKey, { reason = '', input = {}, env = {}, fetchImpl = fetch, sleep } = {}) {
  const res = await callParams(revisionParams(fields, fieldKey, { reason, input, env }), { env, fetchImpl, sleep });
  return { options: parseRevisionOptions(res.text, fieldKey), usage: res.usage, raw: res.text };
}

/**
 * 1つの項目の改善案（3つ）の依頼の中身。バッチにもそのまま出せる。
 * context（週ごとの数字・判定・見立ての手がかり）を渡すと、案の前に【見立て】も書かせる（週次の効果不良・毎月の見直し）
 */
export function revisionParams(fields, fieldKey, { reason = '', input = {}, env = {}, effort, context = '', month = Number(jstToday().slice(5, 7)) } = {}) {
  const field = FIELDS.find((f) => f.key === fieldKey);
  if (!field) throw new Error(`項目がわかりません: ${fieldKey}`);
  const cfg = taskConfig('creative', env);
  const insight = context
    ? `【見立て】
（2〜3文。わかったこと（数字）→ 時期の要素 → 原因の見立て → この直し方で期待できること。会員がそのまま読む文なので、です・ます調で。数字にないこと・競合の条件は書かない）

`
    : '';
  const content = `以下のジョブメドレー原稿のうち、「${field.label}」だけについて、直し方の案を3つ出してください。
案ごとに切り口を変えてください。ほかの項目は出力しません。

【直したい理由】${reason || '応募を増やしたい'}

【いまの時期】${seasonNote(month)}
${context ? `\n【数字と見立ての手がかり】\n${context}\n` : ''}
【求人の情報】
${manuscriptUserContent(input)}

【いまの原稿】
${formatManuscript(fields)}

【出力形式】
${insight}【案1】
（「${field.label}」の本文だけ${fieldKey === 'appeal' ? '。1行のHTML' : ''}）

【案2】
（本文）

【案3】
（本文）`;
  return messageParams({ model: cfg.model, effort: effort || cfg.effort, maxTokens: cfg.maxTokens, system: manuscriptSystem(), messages: [{ role: 'user', content }] });
}

/** 改善案の答えから【見立て】を取り出す（なければ null） */
export function parseRevisionInsight(text) {
  const m = String(text).match(/【見立て】\s*\n([\s\S]*?)(?=\n【案[1-3１-３]】|\s*$)/);
  const t = m?.[1]?.trim();
  return t ? t.slice(0, 600) : null;
}

/** 改善案の答えから【案1】〜【案3】を取り出す */
export function parseRevisionOptions(text, fieldKey) {
  return [...String(text).matchAll(/【案[1-3１-３]】\s*\n([\s\S]*?)(?=\n【案[1-3１-３]】|\s*$)/g)]
    .map((m) => tidyManuscript({ [fieldKey]: m[1].trim() })[fieldKey])
    .filter(Boolean);
}
