// 契約前メニュー（LINE管理画面のリッチメニュー）のボタンから届く文字への返事。
// ボタンのテキストアクションと1文字でも違うと反応しないので、文字は変えないこと。
// 文面を変えるときは、このファイルだけを直す。

export const KEYWORDS = {
  service: 'サービス内容',
  price: '料金・申し込み',
  contracted: 'ご契約済みの方',
  question: '質問する',
};

const MENU_WORDS = ['メニュー', 'menu'];

export const SERVICE_TEXT = `メディホー miniでできること

✓ 求人原稿の作成（ジョブメドレー）
✓ HTMLを活用した、デザイン性の高い原稿
✓ スカウトはテンプレートを使わず1通ずつ作成し、毎月200通配信
✓ 毎月、求人を「新着」に出し直し
✓ 応募数に合わせた原稿の修正と改善案
　（同じエリア・職種・雇用形態の相場との条件比較や、時期に合わせた見直しも）
✓ 掲載の開始・停止
✓ 審査に落ちたときの修正・再申請
✓ 週次・月次のレポート
✓ 採用の相談（24時間）

ここまでやって、月9,800円です。

【オプション】
Airワークの運用（Indeedにも自動で連携）

料金と申し込みは、下のメニューの［料金・申し込み］から。`;

export const PRICE_TEXT_BEFORE_RELEASE = `【料金】
月9,800円（カード払い・12か月契約）
はじめに着手金3万円（打ち合わせと原稿づくり）

【お申し込み】
2027年1月に受付を始めます。
始まったら、このLINEでお知らせします。`;

export const PRICE_TEXT_RELEASED = `【料金】
月9,800円（カード払い・12か月契約）
はじめに着手金3万円（打ち合わせと原稿づくり）

【はじめるまで】
① 下の［申し込む］から入力
② 打ち合わせで、求人原稿をつくります
③ あとは、このLINEでボタンを押すだけ`;

export const CONTRACTED_TEXT = `代表者さまから届いた招待の［登録する］を押すと、登録が終わります。
届いていない場合は、代表者さまに［契約・担当者］→［担当者を招待］から送ってもらってください。`;

export const QUESTION_TEXT = `ご質問をそのまま送ってください。
担当からお返事します。`;

const text = (t) => ({ type: 'text', text: t });

/** パソコン版LINEにはリッチメニューが出ないため、「メニュー」と送られたらボタンで出す。 */
export function menuMessage() {
  return {
    type: 'template',
    altText: 'メニュー',
    template: {
      type: 'buttons',
      text: '下から選んでください。',
      actions: Object.values(KEYWORDS).map((k) => ({ type: 'message', label: k, text: k })),
    },
  };
}

function priceMessages(env) {
  const released = env.RELEASED === 'true' && env.SIGNUP_URL;
  if (!released) return [text(PRICE_TEXT_BEFORE_RELEASE)];
  return [
    text(PRICE_TEXT_RELEASED),
    {
      type: 'template',
      altText: '申し込む',
      template: {
        type: 'buttons',
        text: 'お申し込みはこちらから',
        actions: [{ type: 'uri', label: '申し込む', uri: env.SIGNUP_URL }],
      },
    },
  ];
}

/**
 * 1つのイベントに対する返事を決める。返事をしないときは null。
 * 自由に書かれた質問には自動で返さず、管理画面のチャットで手で返す。
 * @param {object} event LINEのWebhookイベント
 * @param {Record<string, string | undefined>} env 環境変数
 * @returns {object[] | null}
 */
export function buildReply(event, env = {}) {
  if (event?.type !== 'message' || event.message?.type !== 'text') return null;
  const received = event.message.text.trim();

  if (MENU_WORDS.includes(received.toLowerCase())) return [menuMessage()];

  switch (received) {
    case KEYWORDS.service:
      return [text(SERVICE_TEXT)];
    case KEYWORDS.price:
      return priceMessages(env);
    case KEYWORDS.contracted:
      return [text(CONTRACTED_TEXT)];
    case KEYWORDS.question:
      return [text(QUESTION_TEXT)];
    default:
      return null;
  }
}
