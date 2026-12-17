# medihomini-line

メディホー mini（ジョブメドレーの運用代行を月9,800円で。Airワークはオプション）のLINE公式アカウントの仕組み。LINEのWebhookを受けて返事を送り、会員（代表者・担当者）を管理するサーバーです（Vercelで動かし、データベースはNeon）。

## 今できること

**契約前（見込み客）**
- 契約前メニューの4つのボタン（サービス内容／料金・申し込み／ご契約済みの方／質問する）への返事。リリースまでは管理画面の応答メッセージが返し、`RELEASED=true` にするとWebhookが返す
- パソコン版のLINEで「メニュー」と送られたら、ボタンでメニューを出す（パソコン版にはリッチメニューが出ないため）
- 自由に書かれた質問には自動で返さず、管理画面のチャットで手で返す

**会員登録（第2段階）**
- 友だち追加・ブロックの記録（表示名つき）
- 招待コード（8文字・1回限り・代表者30日／担当者7日）で、LINEと契約をひもづける
- 招待リンク `https://（ドメイン）/i/招待コード` を開くと［友だち追加］［登録する］のボタンが出る。［登録する］でトークに招待コードが入るので、送信すれば登録完了
- 代表者：［契約・担当者］→［担当者を招待］で、担当者用の招待をつくって送れる
- 登録した人には、会員用のリッチメニューを出す（`MEMBER_RICHMENU_ID` があるとき）

**管理者のコマンド**（`ADMIN_LINE_USER_IDS` に入っている人がLINEで送る）

| 送る文字 | すること |
| --- | --- |
| 管理 | 使い方を出す |
| 契約登録 法人名 | 契約をつくり、代表者さま用の招待を出す |
| 契約一覧 | 新しい順に20件 |
| 代表者招待 契約番号 | 代表者さま用の招待を出し直す |

文面を変えるときは、契約前メニューは `lib/replies.js`、会員まわりは `lib/handler.js` を直します。ボタンの文字と1文字でも違うと反応しないので、キーワードは変えないでください。

## ファイル

| ファイル | 役割 |
| --- | --- |
| `api/webhook.js` | LINEのWebhookの入口 |
| `api/invite.js` | 招待リンクのページ（`/i/招待コード` をここに回している） |
| `lib/webhook.js` | 署名の確認と、返事の送信 |
| `lib/handler.js` | イベントごとの処理（管理者→招待コード→会員→契約前の順に見る） |
| `lib/replies.js` | 契約前メニューの文面 |
| `lib/invite.js` | 招待コードと、LINEのリンクのつくり方 |
| `lib/store.js` | データベースの読み書き |
| `lib/migrate.js` | データベースの表のつくり（版ごと） |
| `lib/line.js` | LINEとのやりとり（署名・返信・プロフィール・リッチメニュー） |
| `scripts/migrate.js` | 本番デプロイのときに、表を最新の版にそろえる（`vercel.json` の buildCommand） |
| `test/` | 自動テスト（`npm test`。データベースはPGliteで本物と同じPostgresを使う） |

## 環境変数（Vercel → Settings → Environment Variables）

| 名前 | 中身 |
| --- | --- |
| `LINE_CHANNEL_SECRET` | チャネルシークレット（LINE Developers → チャネル基本設定） |
| `LINE_CHANNEL_ACCESS_TOKEN` | チャネルアクセストークン（長期）（LINE Developers → Messaging API設定 → 発行） |
| `DATABASE_URL` ほか | VercelとNeonをつないだときに自動で入る（手で入れない） |
| `ADMIN_LINE_USER_IDS` | 管理者のLINEのユーザーID（U から始まる）。複数ならカンマ区切り。LINE Developers → チャネル基本設定のいちばん下「あなたのユーザーID」 |
| `MEMBER_RICHMENU_ID` | 会員用リッチメニューのID（つくったあとに入れる） |
| `RELEASED` | リリース後に `true` にする。契約前メニューの返事をWebhookが送るようになる |
| `SIGNUP_URL` | 申し込みページのURL（［料金・申し込み］の返事に申し込みボタンが付く） |
| `PUBLIC_BASE_URL` | 招待リンクのドメインを変えたいときだけ（ふだんは不要） |

キーはチャットやコードには書かず、Vercelの環境変数にだけ入れてください。

## データベース

- 表：`organizations`（契約）、`facilities`（事業所）、`line_users`（LINEの友だち。会員なら契約と役割）、`invites`（招待コード）
- 表を変えるときは `lib/migrate.js` の末尾に新しい版を足す（本番に入った版は書き換えない）。本番にpushすると、デプロイのときに自動で入る
- 中身は Vercel → Storage → medihomini-db →［データエディタ］で見られる

## つなぎ方

1. Vercelでこのリポジトリを読み込む（https://vercel.com/new ）。Framework Presetは「Other」のままでよい
2. 環境変数を入れて、再デプロイする
3. LINE公式アカウントの管理画面（https://manager.line.biz/ ）→ 右上［設定］→［Messaging API］→［Messaging APIを利用する］。プロバイダーは「株式会社OMINAS」
4. LINE Developers（https://developers.line.biz/console/ ）→ チャネル →［Messaging API設定］→ Webhook URLに `https://（Vercelのドメイン）/api/webhook` を入れて［検証］。「成功」と出ればつながっている
5. リリース前でも「Webhookの利用」をオンにしてよい（契約前メニューの4つにはWebhookは返さないので、応答メッセージと二重にならない）。会員登録や管理者のコマンドを試せる
6. リリース時は、環境変数 `RELEASED` を `true` にして、応答設定の「応答メッセージ」をオフにする

## テスト

```
npm test
```
