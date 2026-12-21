// 会員の［相談する］：採用・定着・求人の書き方の相談に、24時間すぐ答える（指示書9章。頭脳はSonnet 5.5）。
// - ［相談する］を押すと相談の受付を始める（最後のやりとりから60分）。話題のボタン（応募が来ない など）か、文で送ってもらう
// - 受付中に届いた文に、頭脳が会員の契約・求人・週ごとの数字をふまえて答える。返事はLINEの返信で送り、間に合わなければプッシュで送る
// - 担当がすべきこと（条件の変更・求人の追加や停止・解約や請求の申し出・苦情・頭脳では答えられないこと）は、運営のLINEに知らせて
//   受付を終える（そのあとの文には自動で答えず、担当が管理画面のチャットで返す）
// - IDやパスワードらしき文は、頭脳に渡さず保存もしない（指示書3章。lib/handler.js で受付の外でも同じ）
// - 自動で答える回数は、契約ごとに1日 CONSULT_DAILY_LIMIT 回（ふだんは20回）まで
import { callClaude } from './brain/claude.js';
import { taskConfig } from './brain/models.js';
import { loadMetrics, judgeWeek, seasonNote, weekLine } from './metrics.js';
import { addDays, jstToday, lastCompleteWeek } from './weeks.js';
import { jobLabel, monthlyLimitOf, revisionsLeft } from './revisions.js';

const text = (t) => ({ type: 'text', text: t });
const pb = (label, data) => ({ type: 'postback', label, data, displayText: label });

export const CONSULT_MINUTES = 60;
export const DEFAULT_CONSULT_DAILY_LIMIT = 20;
const HISTORY = 10;
const MAX_INPUT = 1000;
export const ESCALATE_MARK = '【担当へ】';

export const CONSULT_TOPICS = {
  apply: '応募が来ない',
  interview: '面接に来ない',
  retention: 'すぐ辞めてしまう',
  system: '制度・加算のこと',
  other: 'その他',
};

export const CONSULT_TEXTS = {
  start: 'ご相談をどうぞ。採用・定着・求人の書き方のことなら、24時間お答えします。\n下から選ぶか、そのまま文で送ってください（続けて何度でも聞けます）。',
  other: 'どんなことでお困りですか？そのまま文で送ってください。',
  escalated: '担当に確認して、このトークでお返事します。少しお待ちください。',
  manual: 'ご相談を受け取りました。担当からお返事します。',
  secret: 'IDやパスワードは、トークに書かないでください（このメッセージは保存していません）。送ったメッセージは、長押しして［送信取消］で消せます。媒体のログインの設定は、担当がご案内します。',
  limit: '今日はご相談が多いため、続きは担当からお返事します。少しお待ちください。',
  failed: 'うまくお答えできませんでした。少し時間をおいて、もう一度送ってください。',
};

/** ［相談する］の最初のメッセージ（話題のボタンつき） */
export function consultStartMessage() {
  return {
    type: 'text',
    text: CONSULT_TEXTS.start,
    quickReply: { items: Object.entries(CONSULT_TOPICS).map(([k, label]) => ({ type: 'action', action: pb(label, `m=ask&t=${k}`) })) },
  };
}

// ───── 受付（1人1つ） ─────

export async function startConsult(db, { organizationId, userId, topic = null }) {
  await db.query(
    `INSERT INTO consult_sessions (line_user_id, organization_id, topic) VALUES ($1, $2, $3)
     ON CONFLICT (line_user_id) DO UPDATE SET organization_id = EXCLUDED.organization_id, topic = EXCLUDED.topic, updated_at = now()`,
    [userId, organizationId, topic],
  );
}

export async function getConsult(db, userId) {
  const [row] = await db.query(
    `SELECT *, updated_at > now() - make_interval(mins => ${CONSULT_MINUTES}) AS alive FROM consult_sessions WHERE line_user_id = $1`,
    [userId],
  );
  return row ?? null;
}

export async function clearConsult(db, userId) {
  await db.query('DELETE FROM consult_sessions WHERE line_user_id = $1', [userId]);
}

// ───── IDやパスワードらしき文 ─────

const SECRET_WORD = /パスワード|ﾊﾟｽﾜｰﾄﾞ|password|passwd|暗証番号|\bPW\b|\bpass\b/gi;

/** 「パスワード」などの言葉と、値らしきもの（英数字6文字以上、または「：」のあとの文字列）が両方あるか。「パスワードを忘れた」は当たらない */
export function looksLikeSecret(received) {
  const t = String(received ?? '').normalize('NFKC');
  if (!t.match(SECRET_WORD)) return false;
  const rest = t.replace(SECRET_WORD, ' ');
  return /[:=]\s*\S{4,}/.test(rest) || /[!-~]{6,}/.test(rest);
}

// ───── 頭脳への依頼 ─────

/** 毎回同じ部分（キャッシュして安くする）。limit は見直しの月の回数 */
export function consultSystem(limit = 4) {
  return `あなたは株式会社OMINASの採用サービス「メディホー mini」で、LINEで会員の相談に答える担当です。
会員は1〜3事業所の障害福祉事業所（放課後等デイサービス・児童発達支援など）の代表者や職員です。

【答え方】
- 敬語で、結論から短く答える。LINEで読むので、全体で400字くらいまで。見出しや太字（**）は使わず、箇条書きは「・」で3つまで。
- 【会員の情報】に数字がある相談は、その数字にふれて具体的に答える。数字にないこと・実績・事実はつくらない。
- わからないことや決めつけられないことは、そう伝える。必要なら、状況を1つだけ聞き返す。
- 自分から「AI」とは名乗らない。ただし「AIですか？」「人が返信していますか？」と聞かれたら、自動で応答していることを正直に答え、むずかしいことは担当が確認すると伝える。

【案内してよいこと】
- 原稿やスカウトを直したいとき：下のメニューの［ジョブメドレー管理］から頼める。直したいことは1回にまとめて送る（1か月に${limit}回まで。1つの求人の原稿・スカウトで推すこと・送る相手を、まとめて1回。毎週・毎月の改善案を選んで反映したときも1回）。相談の中では直さず、頼み方を案内する。
- 毎週月曜に週次レポート、毎月はじめに月報・見直し案・新着表示の案内が届く。
- カードの変更は［契約・担当者］→［カードの変更］、職員の招待は［契約・担当者］→［担当者を招待］（どちらも代表者だけ）。
- ［会員ページ］で、契約・求人と原稿・月報・今月の見直しの残りの回数を見られる。

【サービスの条件】（聞かれたら、このとおり答える）
- 料金は月9,800円（税別）、着手金は3万円（税別）。最低契約期間は12か月で、途中解約はない。13か月目からは1か月ごとの自動更新。
- 支払いはクレジットカード（毎月払い、または1年分まとめて払い）。
- 媒体はジョブメドレー。Airワークはオプション。Indeedに直接出す求人は扱わない。
- スカウトはテンプレートを使わず1通ずつ書き、ジョブメドレーで毎月200通送る。誰に何を推すかと送る相手の条件は、会員が決める。

【やらないこと】（頼まれたら、理由をひとこと添えて断る）
- 応募者・求職者とのやりとり（メッセージの返信、面接の日程調整、合否の連絡）
- 給与・休日・勤務時間など、求人の条件を決めること（決めるのは事業所。こちらは見せ方の提案まで）
- 加算や助成金などの申請書類の作成（社労士・行政書士の業務）
- ほかの事業所の情報を出すこと
- IDやパスワードを受け取ること

【制度・加算・法律の相談】
一般的な考え方を答え、最後に必ず「最終的な判断は、自治体や専門家（社労士など）に確認してください。」と添える。

【担当に回すこと】
次のときは、会員への答えに「担当に確認して、このトークでお返事します。」と書き、いちばん最後の1行に「${ESCALATE_MARK}」に続けて、担当がすることを1行で書く（この行は会員には見えない）。
- 給与・勤務時間・休日などの条件が変わった、求人を増やしたい・止めたい・再開したい、写真を変えたい
- 解約・契約・請求についての申し出や、こちらでは決められない質問
- 苦情や不具合（届かない・動かない など）
- あなたが答えられない、または答えるべきでないこと
解約の申し出には、次の内容で答えてから${ESCALATE_MARK}を付ける：月9,800円は12か月の利用を前提にした価格のため、途中解約はないこと／人の手で動く採用代行に頼めば、1か月分だけで1年分を超えるのが普通なこと／満了日（【会員の情報】の満了日）までは、定着や次の募集の準備にそのまま使えること。採用が決まったと書かれていれば、はじめにお祝いをひとこと添える。`;
}

const ymd = (v) => (v ? jstToday(new Date(v)) : null);
const ROLE = { owner: '代表者', staff: '担当者' };
const JOB_STATUS = { draft: '準備中', active: '掲載中', stopped: '停止中' };

/** 会員の情報（契約・今月の見直しの残り・求人ごとの直近2週の数字と判定・今日の日付と時期） */
export async function consultContext(db, member, env = {}, now = new Date()) {
  const [org] = await db.query(
    `SELECT name, status, plan, paid_through, cancel_at, created_at, created_at + interval '12 months' - interval '1 day' AS min_term_end
       FROM organizations WHERE id = $1`,
    [member.organization_id],
  );
  const jobs = await db.query(
    `SELECT j.id, j.job_type, j.employment_type, j.status, f.name AS facility_name
       FROM job_postings j JOIN facilities f ON f.id = j.facility_id
      WHERE f.organization_id = $1 ORDER BY f.id, j.id`,
    [member.organization_id],
  );
  const week = lastCompleteWeek(now);
  const metrics = await loadMetrics(db, jobs.map((j) => j.id), addDays(week, -35), week);
  const left = await revisionsLeft(db, member.organization_id, env);
  const limit = monthlyLimitOf(env);
  const end = org.plan === 'annual' && org.paid_through ? ymd(org.paid_through) : ymd(org.min_term_end);
  const jobLines = jobs.length
    ? jobs.map((j) => {
        const byWeek = metrics[j.id]?.jobmedley ?? {};
        const judge = judgeWeek(byWeek, week);
        const nums = byWeek[week] || byWeek[addDays(week, -7)] ? `\n　${weekLine(addDays(week, -7), byWeek[addDays(week, -7)])}\n　${weekLine(week, byWeek[week])}` : '（数字はまだありません）';
        return `・${jobLabel(j)}（${JOB_STATUS[j.status] ?? j.status}）${nums}${judge?.poor ? `\n　判定：効果不良（${judge.reasons.map((r) => r.text).join('／')}）` : ''}`;
      }).join('\n')
    : 'まだ求人はありません（初期設計の打ち合わせのあとに入ります）';
  const today = jstToday(now);
  return `【会員の情報】
相談している人：${member.display_name ? `${member.display_name}さん` : '（名前なし）'}（${ROLE[member.role] ?? member.role}）
契約：${org.name}／${org.plan === 'annual' ? '1年分まとめて払い' : '毎月払い'}／ご契約日 ${ymd(org.created_at)}／最低契約期間の満了日 ${end}${org.cancel_at ? `／解約受付済み（${ymd(new Date(new Date(org.cancel_at).getTime() - 1000))}まで利用）` : ''}${org.status === 'paused' ? '／お支払いの確認待ちで停止中' : ''}
今月の見直しの残り：あと${left}回（毎月${limit}回まで）
求人とジョブメドレーの週ごとの数字：
${jobLines}
今日：${today}（時期：${seasonNote(Number(today.slice(5, 7)))}）`;
}

/** 前のやりとり（24時間以内・最後の10件）と今回の相談を、交互の会話にする */
async function conversation(db, userId, question) {
  const rows = (
    await db.query(
      `SELECT role, content FROM consult_messages
        WHERE line_user_id = $1 AND created_at > now() - interval '24 hours'
        ORDER BY id DESC LIMIT ${HISTORY}`,
      [userId],
    )
  ).reverse();
  const out = [];
  for (const m of [...rows, { role: 'user', content: question }]) {
    if (!out.length && m.role !== 'user') continue;
    const last = out[out.length - 1];
    if (last?.role === m.role) last.content += `\n${m.content}`;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

/** 頭脳の答えを、会員への答えと担当への1行に分ける */
export function splitAnswer(raw) {
  const s = String(raw ?? '').trim();
  const i = s.indexOf(ESCALATE_MARK);
  if (i < 0) return { answer: s, staff: null };
  return { answer: s.slice(0, i).trim(), staff: s.slice(i + ESCALATE_MARK.length).split('\n')[0].trim() || '内容を確認してください' };
}

const adminIds = (env) => (env.ADMIN_LINE_USER_IDS ?? '').split(/[\s,]+/).filter(Boolean);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * 相談に答える（話題のボタン topicKey か、届いた文 input）。返すのは会員への返事のメッセージ。
 * @param {{ db: object, env: object, fetch?: Function, sleep?: Function, line?: object, log?: Function }} ctx
 */
export async function answerConsult(ctx, { member, userId, input = '', topicKey = null }) {
  const { db, env } = ctx;
  const log = ctx.log ?? console.error;
  const orgId = member.organization_id;
  const push = ctx.line?.push;
  const notify = (body) => Promise.all(adminIds(env).map((id) => (push ? push(id, [text(clip(body, 4900))]).catch(log) : null)));

  // 1日の上限：超えたら担当へ（運営への知らせは1日1回）
  const limit = Number(env.CONSULT_DAILY_LIMIT) || DEFAULT_CONSULT_DAILY_LIMIT;
  const [{ n }] = await db.query(
    `SELECT count(*)::int AS n FROM consult_messages
      WHERE organization_id = $1 AND role = 'assistant'
        AND created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Tokyo') AT TIME ZONE 'Asia/Tokyo')`,
    [orgId],
  );
  if (n >= limit) {
    await clearConsult(db, userId);
    const [claimed] = await db.query(
      "INSERT INTO settings (key, value) VALUES ($1, 'x') ON CONFLICT (key) DO NOTHING RETURNING key",
      [`consult_limit:${orgId}:${jstToday()}`],
    );
    if (claimed) await notify(`【相談から担当へ】${member.organization_name}（契約#${orgId}）\n今日の自動の答えが上限（${limit}回）に届きました。続きの相談には、管理画面のチャットで返してください。`);
    return [text(CONSULT_TEXTS.limit)];
  }

  const question = topicKey ? `［相談する］で「${CONSULT_TOPICS[topicKey]}」を選びました。` : String(input).trim().slice(0, MAX_INPUT);
  ctx.line?.startLoading?.(userId, 30)?.catch?.(() => {});
  const cfg = taskConfig('chat', env);
  let res;
  try {
    res = await callClaude({
      apiKey: env.ANTHROPIC_API_KEY,
      model: cfg.model,
      effort: cfg.effort,
      maxTokens: cfg.maxTokens,
      system: [
        { type: 'text', text: consultSystem(monthlyLimitOf(env)), cache_control: { type: 'ephemeral' } },
        { type: 'text', text: await consultContext(db, member, env) },
      ],
      messages: await conversation(db, userId, question),
      fetchImpl: ctx.fetch ?? fetch,
      sleep: ctx.sleep,
    });
  } catch (err) {
    log(err);
    return [text(CONSULT_TEXTS.failed)];
  }
  const { answer, staff } = splitAnswer(res.text);
  if (!answer) return [text(CONSULT_TEXTS.failed)];
  const reply = staff && !answer.includes('担当に確認') ? `${answer}\n\n${CONSULT_TEXTS.escalated}` : answer;
  await db.transaction([
    { text: "INSERT INTO consult_messages (organization_id, line_user_id, role, content) VALUES ($1, $2, 'user', $3)", params: [orgId, userId, question] },
    {
      text: "INSERT INTO consult_messages (organization_id, line_user_id, role, content, escalated, usage) VALUES ($1, $2, 'assistant', $3, $4, $5::jsonb)",
      params: [orgId, userId, reply, Boolean(staff), JSON.stringify(res.usage ?? {})],
    },
  ]);
  if (staff) {
    // 担当が引き継ぐ：受付を終え、運営に知らせる（そのあとの文には自動で答えない）
    await clearConsult(db, userId);
    await notify(
      `【相談から担当へ】${member.organization_name}（契約#${orgId}）\n${member.display_name ?? '会員'}さん（${ROLE[member.role] ?? member.role}）\n担当がすること：${staff}\n\n会員の相談：\n${clip(question, 600)}\n\n自動の返事：\n${clip(reply, 600)}\n\n続きは、LINE公式アカウントの管理画面のチャットで返してください。`,
    );
  } else {
    await db.query('UPDATE consult_sessions SET updated_at = now() WHERE line_user_id = $1', [userId]);
  }
  return [text(clip(reply, 4900))];
}
