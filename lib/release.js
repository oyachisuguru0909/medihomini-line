// リリースの準備：あと何が残っているかを、カルテのページの［リリースの準備を確かめる］で一覧にする（管理者用）。
// 読むだけで、何も変えない。RELEASED=true のあとは、毎朝の点検（lib/health.js）がテスト環境のキーや案のままの規約を知らせる。
import { TERMS_VERSION } from './legal.js';
import { stripeRequest } from './stripe.js';

const WEBHOOK_PATH = '/api/stripe/webhook';

/**
 * @returns {Promise<{ ok: boolean, label: string, hint: string }[]>} ok=false が残っていること
 */
export async function releaseChecklist(db, { env = {}, fetchImpl = fetch } = {}) {
  const items = [];
  const add = (ok, label, hint = '') => items.push({ ok: Boolean(ok), label, hint: ok ? '' : hint });

  const sk = env.STRIPE_SECRET_KEY ?? '';
  const live = /^(sk|rk)_live_/.test(sk);
  add(live, 'Stripeが本番のキーになっている', sk
    ? 'いまはテスト環境のキーです。本番のキー2つ（STRIPE_SECRET_KEY・STRIPE_WEBHOOK_SECRET）をVercelに貼り替えます。税率・商品・料金は、仕組みが自動でつくります'
    : 'STRIPE_SECRET_KEY がありません');
  if (sk) {
    try {
      const { data } = await stripeRequest('GET', '/webhook_endpoints', { secretKey: sk, fetchImpl, params: { limit: 100 } });
      const ok = (data ?? []).some((w) => String(w.url ?? '').includes(WEBHOOK_PATH) && w.status === 'enabled');
      add(ok, `StripeのWebhookの送信先がある（${live ? '本番' : 'テスト環境'}）`, `Stripeの［開発者 → Webhook］で、送信先 https://（ドメイン）${WEBHOOK_PATH} を作り、署名の鍵を STRIPE_WEBHOOK_SECRET に貼ります`);
    } catch (err) {
      add(false, 'StripeのWebhookの送信先がある', `確かめられませんでした（${String(err?.message ?? err).slice(0, 120)}）`);
    }
  }

  add(!/draft/i.test(TERMS_VERSION), '規約が確定版になっている', `いまは案（${TERMS_VERSION}）です。弁護士の確認のあと、空欄（電話番号・メールアドレス・管轄の裁判所・制定日・Airワークの料金など）を埋め、docs/legal とClaude Docsの案をそろえて、TERMS_VERSION を確定版にします`);

  const tests = await db.query("SELECT id, name FROM organizations WHERE name LIKE '%テスト%' ORDER BY id");
  add(!tests.length, 'テスト用の契約が残っていない', `残っています：${tests.map((o) => `${o.id}「${o.name}」`).join('、')}。リリースの前に消します（本人の登録も解除）`);

  add(Boolean(env.SCHEDULING_URL), '打ち合わせの予約ページ（SCHEDULING_URL）が入っている', 'Jicooなどの予約ページのURLを入れます');
  add(Boolean(env.ANTHROPIC_API_KEY), '頭脳のキー（ANTHROPIC_API_KEY）が入っている', 'Claude Consoleでキーをつくり、Vercelに貼ります');

  add(env.RELEASED === 'true', 'RELEASED=true（契約前メニューの返事を仕組みに切り替える）', 'リリースの日に true にし、LINE公式アカウントの応答メッセージをオフにします（Webhookはオンのまま）');
  return items;
}
