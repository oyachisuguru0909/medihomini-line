# medihomini-line

メディホー mini（ジョブメドレーの運用代行を月9,800円で。Airワークはオプション）のLINE公式アカウントの仕組み。LINEのWebhookを受けて、返事を送るサーバーです（Vercelで動かします）。

## 今できること（第1段階）

- 契約前メニューの4つのボタン（サービス内容／料金・申し込み／ご契約済みの方／質問する）への返事
- パソコン版のLINEで「メニュー」と送られたときに、ボタンでメニューを出す（パソコン版にはリッチメニューが出ないため）
- 自由に書かれた質問には自動で返さず、LINE公式アカウントの管理画面のチャットで手で返す

文面を変えるときは `lib/replies.js` だけを直します。ボタンの文字と1文字でも違うと反応しないので、キーワードは変えないでください。

## ファイル

| ファイル | 役割 |
| --- | --- |
| `api/webhook.js` | LINEのWebhookの入口 |
| `lib/webhook.js` | 署名の確認と、返事の送信 |
| `lib/replies.js` | 返事の文面と、どの文字にどう返すか |
| `lib/line.js` | LINEとのやりとり（署名の確認・返信API） |
| `test/` | 自動テスト（`npm test`） |

## 環境変数（Vercel → Settings → Environment Variables）

| 名前 | 中身 |
| --- | --- |
| `LINE_CHANNEL_SECRET` | チャネルシークレット（LINE Developers → チャネル基本設定） |
| `LINE_CHANNEL_ACCESS_TOKEN` | チャネルアクセストークン（長期）（LINE Developers → Messaging API設定 → 発行） |
| `RELEASED` | リリース後に `true` にする。［料金・申し込み］の返事に申し込みボタンが付く |
| `SIGNUP_URL` | 申し込みページのURL（`RELEASED` が `true` のときに使う） |

キーはチャットやコードには書かず、Vercelの環境変数にだけ入れてください。

## つなぎ方

1. Vercelでこのリポジトリを読み込む（https://vercel.com/new ）。Framework Presetは「Other」のままでよい
2. 環境変数を入れて、再デプロイする
3. LINE公式アカウントの管理画面（https://manager.line.biz/ ）→ 右上［設定］→［Messaging API］→［Messaging APIを利用する］。プロバイダーは「株式会社OMINAS」
4. LINE Developers（https://developers.line.biz/console/ ）→ チャネル →［Messaging API設定］→ Webhook URLに `https://（Vercelのドメイン）/api/webhook` を入れて［検証］。「成功」と出ればつながっている
5. リリースまでは「Webhookの利用」はオフのまま（今の返事は、管理画面の応答メッセージが送っている）
6. リリース時は、応答設定でWebhookをオン、応答メッセージをオフにする（両方オンだと返事が二重に届く）

## テスト

```
npm test
```
