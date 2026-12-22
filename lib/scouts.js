// スカウト文づくり（指示書8章・16章）。テンプレートを使わず、相手のプロフィールに合わせて1通ずつ書く（Opusの1段軽い設定＝effort high）。
// いまはカルテのページで運営が使う：ジョブメドレーの画面から相手のプロフィールを貼る → 件名と本文ができる → コピーして送る。
// 実行システム（VPS）ができたら、同じ作り方をまとめて（バッチで）使う。
// - 会員が選んだ毎月の作戦（lib/strategy.js）があれば、それに合わせる。選ばれていない案は使わない
// - 構成は ①キャッチコピー ②サブキャッチ ③✓条件一覧 ④CTA。条件は求人の情報と原稿にある事実だけ
// - 求職者のプロフィールと文そのものは残さない。残すのは日時・求人・切り口だけ（scout_drafts）
// - 1契約で月 SCOUT_MONTHLY_LIMIT 回（ふだんは300回。送る200通に、つくり直しの分を足した数）まで
import { callClaude } from './brain/claude.js';
import { taskConfig } from './brain/models.js';
import { FIELDS, manuscriptUserContent } from './brain/manuscript.js';
import { buildManuscriptInput } from './karte.js';
import { usageYen } from './usage.js';
import { currentStrategy, manuscriptExcerpt, strategyText } from './strategy.js';

export const DEFAULT_SCOUT_MONTHLY_LIMIT = 300;
export const SCOUT_ANGLES = ['経験者', '無資格・未経験', 'ブランクあり', 'その他'];
const MAX_PROFILE = 4000;
const FIELD_LABELS = Object.fromEntries(FIELDS.map((f) => [f.key, f.label]));

export class ScoutError extends Error {}

export const SCOUT_SYSTEM = `あなたは株式会社OMINASの採用代行で、ジョブメドレーのスカウト文を書く担当です。障害福祉・医療の事業所の求人に合う求職者へ、1通ずつ書き分けます（テンプレートは使いません）。

【書き方】
- 構成は ①キャッチコピー ②サブキャッチ ③✓条件一覧 ④CTA の順。短く読みやすく（本文は全体で250〜450文字）。
- ①と②は、相手のプロフィール（資格・経験・希望の条件・自己PR）から、求人と合う点を1〜2つ選んで書く。プロフィールに書かれていないことは書かない（性格や好みを推測で書かない）。
- 「ご経歴を拝見し〇〇な方と感じ」は使わず、「〇〇な方にぜひ知ってほしくて」のように書く。
- ③は「✓」で始まる行を3〜5行。給与・勤務時間・休日・待遇などは【求人の情報】と【いまの原稿】にある事実だけを書く。盛らない。書かれていない条件はつくらない。
- ④には、気軽に面談できること（見学や面談だけでもよい）と、電話・メッセージでの質問も受け付けることを必ず入れる。
- 性別や年齢を限定する表現は使わない。
- 【スカウトの作戦と送る相手】の送る相手の条件に合わない人だとわかるときは、本文の代わりに【切り口】を「その他」、【件名】を「条件外」とだけ書く。
- 【会員が選んだ作戦】があれば、推すことと切り口をそれに合わせる（なければ【スカウトの作戦と送る相手】に合わせる）。
- 件名は、相手にいちばん響く1点を30文字以内で。

【出力形式】（見出しの文字は変えない）
【切り口】
経験者／無資格・未経験／ブランクあり／その他 のどれか1つ
【件名】
（30文字以内）
【本文】
（①キャッチコピー）
（②サブキャッチ）
✓ …
✓ …
（④CTA）`;

/** 頭脳への依頼（毎回同じ部分はキャッシュ） */
export function scoutParams({ input, fields = {}, scoutPlan = null, strategy = null, profile, env = {}, effort }) {
  const cfg = taskConfig('scoutWriting', env);
  const manuscript = manuscriptExcerpt(fields, FIELD_LABELS);
  const jobInfo = manuscriptUserContent(input)
    .replace(/^[^\n]*\n\n/, '') // 1行目（原稿づくりの指示）は使わない
    .replace(/【掲載中のほかの求人のタイトル】[\s\S]*?(?=【その他メモ】)/, '');
  const content = `【求人の情報】
${jobInfo}

【いまの原稿】
${manuscript || '（まだありません）'}

【スカウトの作戦と送る相手】
${scoutPlan?.trim() || 'まだ登録がありません'}

【会員が選んだ作戦】
${strategy ? strategyText(strategy) : 'なし'}

【相手のプロフィール】
${profile}`;
  return {
    model: cfg.model,
    effort: effort || cfg.effort,
    maxTokens: cfg.maxTokens,
    system: [{ type: 'text', text: SCOUT_SYSTEM, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content }],
  };
}

/** 答えを分ける */
export function parseScout(text) {
  const s = String(text ?? '');
  const block = (name) => s.match(new RegExp(`【${name}】[ \\t]*\\n([\\s\\S]*?)(?=\\n【(?:切り口|件名|本文)】|\\s*$)`))?.[1]?.trim() ?? '';
  const angleRaw = block('切り口');
  const angle = SCOUT_ANGLES.find((a) => angleRaw.includes(a)) ?? 'その他';
  return { angle, title: block('件名').split('\n')[0].trim(), body: block('本文') };
}

/** 決まりに合わないところ（送る前に直してもらう。つくり直しの理由にはしない） */
export function scoutWarnings({ title, body }) {
  const w = [];
  if (!body) w.push('本文がありません。もう一度つくってください');
  if ([...title].length > 30) w.push(`件名が30文字を超えています（${[...title].length}文字）`);
  if (/拝見/.test(body)) w.push('「拝見し」の言い回しが入っています（「〇〇な方にぜひ知ってほしくて」に直してください）');
  if ((body.match(/^\s*[✓✔]/gm) ?? []).length < 2) w.push('「✓」の条件一覧が足りません');
  if (!/面談|見学/.test(body)) w.push('CTAに、気軽に面談できることが入っていません');
  if (!/電話|メッセージ/.test(body)) w.push('CTAに、電話・メッセージでの質問を受け付けることが入っていません');
  if (/女性限定|男性限定|女性のみ|男性のみ|女性歓迎|男性歓迎|\d+\s*歳\s*(以下|まで|未満)|若い方|若手限定/.test(`${title}\n${body}`)) w.push('性別や年齢を限定する表現があります（法律で認められた例外を除き、使えません）');
  return w;
}

/**
 * 1通つくる。プロフィールと文は残さず、日時・求人・切り口・使った量だけを記録する。
 * @returns {Promise<{ angle: string, title: string, body: string, warnings: string[], yen: number, left: number }>}
 */
export async function writeScout(db, { jobPostingId, profile, by, env = {}, fetchImpl = fetch, sleep }) {
  const text = String(profile ?? '').trim();
  if (text.length < 20) throw new ScoutError('相手のプロフィールを貼ってください（資格・経験・希望の条件・自己PRなど）');
  if (text.length > MAX_PROFILE) throw new ScoutError(`プロフィールは${MAX_PROFILE}文字までにしてください`);
  if (!env.ANTHROPIC_API_KEY) throw new ScoutError('頭脳のキー（ANTHROPIC_API_KEY）がまだ設定されていません');
  const [job] = await db.query(
    'SELECT j.id, j.scout_plan, f.organization_id FROM job_postings j JOIN facilities f ON f.id = j.facility_id WHERE j.id = $1',
    [Number(jobPostingId)],
  );
  if (!job) throw new ScoutError('求人が見つかりません');
  const limit = Number(env.SCOUT_MONTHLY_LIMIT) || DEFAULT_SCOUT_MONTHLY_LIMIT;
  const [{ n }] = await db.query(
    `SELECT count(*)::int AS n FROM scout_drafts
      WHERE organization_id = $1 AND created_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')`,
    [job.organization_id],
  );
  if (n >= limit) throw new ScoutError(`この契約の今月のスカウト文づくりは${limit}回までです`);
  const input = await buildManuscriptInput(db, job.id);
  const [latest] = await db.query('SELECT fields FROM manuscripts WHERE job_posting_id = $1 ORDER BY id DESC LIMIT 1', [job.id]);
  const st = await currentStrategy(db, job.id);
  const params = scoutParams({ input, fields: latest?.fields ?? {}, scoutPlan: job.scout_plan, strategy: st?.strategy ?? null, profile: text, env });
  const res = await callClaude({ apiKey: env.ANTHROPIC_API_KEY, ...params, fetchImpl, sleep });
  const out = parseScout(res.text);
  if (out.title === '条件外') throw new ScoutError('この方は、スカウトの欄の送る相手の条件に合わないようです。送らないでください（回数には数えません）');
  if (!out.body) throw new ScoutError('スカウト文をつくれませんでした。もう一度お試しください');
  await db.query('INSERT INTO scout_drafts (organization_id, job_posting_id, angle, created_by, usage) VALUES ($1, $2, $3, $4, $5::jsonb)', [
    job.organization_id,
    job.id,
    out.angle,
    by ?? null,
    JSON.stringify(res.usage ?? {}),
  ]);
  // その場でつくるので、バッチの倍の料金（Opus 5.5：入力4ドル・出力20ドル／100万トークン）
  return { ...out, warnings: scoutWarnings(out), yen: usageYen(res.usage ?? {}) * 2, left: Math.max(0, limit - n - 1) };
}

/** 今月つくった数（契約ごと。カルテのページに出す） */
export async function scoutCounts(db) {
  return db.query(
    `SELECT organization_id, count(*)::int AS n FROM scout_drafts
      WHERE created_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')
      GROUP BY organization_id`,
  );
}
