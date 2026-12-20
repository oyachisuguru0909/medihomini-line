# medihomini-line

メディホー mini（ジョブメドレーの運用代行を月9,800円で。Airワークはオプション）のLINE公式アカウントの仕組み。LINEのWebhookを受けて返事を送り、会員（代表者・担当者）を管理するサーバーです（Vercelで動かし、データベースはNeon）。

## 今できること

**契約前（見込み客）**
- 契約前メニューの4つのボタン（サービス内容／料金・申し込み／ご契約済みの方／質問する）への返事。リリースまでは管理画面の応答メッセージが返し、`RELEASED=true` にするとWebhookが返す
- パソコン版のLINEで「メニュー」と送られたら、ボタンでメニューを出す（パソコン版にはリッチメニューが出ないため）
- 自由に書かれた質問には自動で返さず、管理画面のチャットで手で返す

**会員登録（第2段階）**
- 友だち追加・ブロックの記録（表示名つき）
- 招待は「リンクを開いて［登録する］を押すだけ」。会員にコードを見せたり打たせたりしない（本人決定）
  - 招待リンク `https://liff.line.me/LIFF_ID?t=合言葉` を開くと、LINEの中で登録ページ（LIFF）が開き「〇〇の担当者として登録します」と［登録する］が出る
  - 押すと、LINEログインのIDトークンでその人のLINEを確かめて登録し、会員用リッチメニューに切り替え、トークにも登録のお知らせを送る
  - 招待は1回限り・代表者30日／担当者7日
- 代表者：［契約・担当者］→［担当者を招待］で、担当者用の招待リンクをつくって送れる（［LINEで送る］で送り先を選べる）
- 代表者の登録は、本番ではLINEからの申し込み・支払いで自動（Stripeとつないでから）。それまでのテストと例外は、管理者のコマンドで招待を出す
- 会員用リッチメニュー（`assets/richmenu-member.png`）は、本番デプロイのときに自動で登録する。画像かボタンが変わったときだけ登録し直し、会員全員に表示して古いものを消す。新しく登録した人にも表示する

**申し込みと支払い（Stripe）**
- ［申し込む］→ 申し込みページ（LIFF）で金額と大事な条件（12か月契約・途中解約なし・成果の保証なし）を見せる → 利用規約とプライバシーポリシーへの同意にチェック →［同意してお支払いへ進む］→ Stripeの支払い画面（法人名・事業所名・電話番号もここで入力）
- 同意した規約の版（`lib/legal.js` の `TERMS_VERSION`）と日時を、Stripeの支払い画面に持たせ、契約のデータ（`organizations.terms_version` と `terms_agreed_at`）に残す。古い版のページから来た申し込みは断り、開き直してもらう
- 料金は税別で、消費税10%（外税）を足す。初回は月額9,800円＋着手金30,000円（税込43,780円）、2か月目から毎月10,780円（税込）
- 支払いが終わると、Stripeからの通知で契約・事業所・代表者をつくり、会員用メニューに切り替えて、LINEでお知らせする（同じ通知が何度来ても二重にならない）
- 支払いが止まったら契約を「停止中」にし、代表者にカードの変更ボタンを送る（Stripeの再試行のたびには送らない）。戻ったら「利用中」にして再開を知らせる。契約が終わったら「解約」にする
- カードの変更：代表者の［契約・担当者］→［カードの変更］で期限つき（1時間）のリンクが届き、開くとStripeのカスタマーポータルへ移る。変えられるのは支払い方法と請求書の確認だけ（解約はできない）。ポータルの設定はAPIで1回だけつくり、IDを覚えておく（テスト環境と本番で別）
- `SCHEDULING_URL`（いまはJicooの予約ページ）を入れると、支払いのあとのLINEのお知らせと、支払い後のありがとうページに、打ち合わせの日時を選ぶリンクを出す
- Stripeの料金は検索キー `medihomini_monthly`（月額）と `medihomini_setup`（着手金）で探す。税率は「日本・10%・外税」を探す

**原稿の見直し（会員の［ジョブメドレー管理］）**（`lib/revisions.js`）
- 会員は文字を打たず、ボタンだけで進む：求人を選ぶ → 見直す項目（訴求文タイトル・訴求文・仕事内容・教育体制・待遇・歓迎要件）→ 理由（応募を増やしたい・時期に合わせたい・読みやすくしたい・ほかの求人と差をつけたい）
- 頭脳が案を3つつくる（バッチに出す。できたらカルーセルで届く）→［この案にする］→［反映する］で反映待ちになり、運営のLINEに「反映のお願い」（貼る文つき）が届く。確認ボタンは最初の1回だけ有効
- ジョブメドレーへの反映は、実行システム（VPS）ができるまでは運営が手で行い、［反映しました］を押すと会員に知らせ、最新の原稿にその項目を差し替えた版を残す
- 条件そのもの（給与・時間・休日など）は事実なので、頭脳には書き換えさせない。決まりに合わない案（作った声・同じタイトル・崩れたHTML）は落とす
- 1契約あたりの依頼は1日 `REVISION_DAILY_LIMIT`（ふだんは3回）・1か月 `REVISION_MONTHLY_LIMIT`（ふだんは20回）まで（最大品質は1回ごとの費用が大きいため）。停止中の契約は使えない

**会員ページ**（会員メニューの［会員ページ］→［会員ページを開く］。`https://liff.line.me/LIFF_MYPAGE_ID`）
- ご契約の状態・ご契約日・最低契約期間の満了日、求人と最新の原稿（見るだけ）、改善案の依頼の状況、規約のリンク
- 代表者は［カードの変更・請求書の確認］から、カードの変更ページへ進める
- 見えるのは自分の契約の分だけ（LINEログインで確かめる）。原稿の「直すところ」や使った量などの運営向けの情報は出さない
- 会員の改善案がつくれなかったときは、運営のLINEにも理由を知らせる

**管理者のコマンド**（`ADMIN_LINE_USER_IDS` に入っている人がLINEで送る）

| 送る文字 | すること |
| --- | --- |
| 管理 | 使い方を出す |
| 契約登録 法人名 | 契約をつくり、代表者さま用の招待を出す |
| 契約一覧 | 新しい順に20件 |
| 代表者招待 契約番号 | 代表者さま用の招待を出し直す |
| 申込リンク | 申し込みページのリンクを出す（テスト用） |
| 自分の登録を解除 | 自分のLINEを会員から外す（申し込みのテスト用） |
| カルテ | カルテのページ（事業所・求人・スタッフの声・原稿）のリンクを出す |

**カルテのページ（管理者用）**（`https://liff.line.me/LIFF_ADMIN_ID`。パソコンのブラウザでも開ける）
- 打ち合わせで聞いたことを入れる：事業所（サービス種別・場所・オープン前か・特徴）、スタッフの声（実際の声だけ。イニシャルは M.T の形）、求人（職種・給与・勤務時間など）
- 求人ごとの［原稿をつくる］で頭脳が原稿をつくる。バッチに出してすぐ返し、できたら受け取って管理者のLINEにも知らせる（混み具合により数分〜1時間ほど。ページは閉じてよい）
- できた原稿は12項目ごとにコピーでき、訴求文は見た目も確かめられる。直すところ（作った声・同じタイトルなど）と、会員に確かめる項目（「（要確認）」）を出す
- 入れられるのは `ADMIN_LINE_USER_IDS` の人だけ（LINEログインで確かめる）

**頭脳（Claude API）**（`lib/brain/`）
- 原稿づくり：事業所カルテの情報から、ジョブメドレーの管理画面の12項目をつくる（Opus 5.5・effort max）。1つの項目の直し方を3案つくる
- 最大品質の仕事は Message Batches API に出す（Opus 5.5 の max は5分を超えることがあり、Vercelの関数の時間制限に収まらないため。料金も半額。多くは1時間以内に終わり、24時間で期限切れ）。結果は `lib/brain/queue.js` が受け取る：カルテのページの確認のたび・LINEの受信のたび・定期実行（`/api/cron/brain`）。同じ仕事は `checked_at` で間をあけ、二重に受け取らない
- 定期実行は Hobby では1日1回しか動かせないため、いまは `vercel.json` で1日1回。Vercel Pro にしたら `"* * * * *"`（毎分）に変える
- Opus 5.5 の max は、原稿1本で出力（考えた分を含む）が約10万トークン（バッチで約160円）。出力の上限はモデルの最大の128Kにしている。それでも上限に届いて切れたら、1回だけ1段下げた設定（`BRAIN_CREATIVE_FALLBACK_EFFORT`、ふだんは xhigh）でつくり直し、そのことを知らせに添える（空にすると、つくり直さずに失敗にする）
- できた原稿には、使った量（出力トークンと概算の円）をカルテのページに出す
- 書き方の知識は、原稿作成ツール（Manuscript Studio）のものをそのまま使う。ツール側を直したら `node scripts/sync-manuscript-knowledge.mjs <ManuscriptStudio.jsxのパス> <コミットID>` で写し直す（`lib/brain/knowledge/jobmedley.js` は手で直さない）
- そのうえで、メディホー mini の決まりで上書きする：事実だけ（ないものは「（要確認）」）、スタッフの声は実際の声だけ（なければ入れない）、オープン前は声を入れずオープニングスタッフの見せ方、✔（✅は使わない）、ほかの求人と同じタイトルにしない
- できた原稿は、決まりに合っているかを自動で確かめる（足りない項目、作った声、同じタイトル、危ないHTML、（要確認）の項目）
- モデルと設定は `lib/brain/models.js` だけで切り替える（原稿など＝Opus 5.5のmax、スカウトの書き分け＝Opus 5.5のhigh、やりとり＝Sonnet 5.5）

**規約などのページ**（ビルドのたびに `docs/legal/*.md` から `public/` に書き出す）

| ページ | 元の文章 |
| --- | --- |
| /terms（利用規約） | `docs/legal/terms.md` |
| /privacy（プライバシーポリシー） | `docs/legal/privacy.md` |
| /tokushoho（特定商取引法に基づく表記） | `docs/legal/tokushoho.md` |

文章を直したら `lib/legal.js` の `TERMS_VERSION` を上げます（`-draft` で終わる版のあいだは、ページに「公開前の案」と出し、検索にも載せません）。

文面を変えるときは、契約前メニューは `lib/replies.js`、会員まわりは `lib/handler.js` を直します。ボタンの文字と1文字でも違うと反応しないので、キーワードは変えないでください。

## ファイル

| ファイル | 役割 |
| --- | --- |
| `api/webhook.js` | LINEのWebhookの入口 |
| `api/liff/[page].js` | LINEの中で開くページ（LIFF）の入口。/api/liff/register・signup・admin・mypage を1つの関数で振り分ける（Vercel Hobbyは1回のデプロイで関数12個までのため） |
| `api/app/[action].js` | ページから呼ばれる窓口。/api/app/register・signup・admin・member を1つの関数で振り分ける |
| `lib/webhook.js` | 署名の確認と、返事の送信 |
| `lib/handler.js` | トークのイベントごとの処理（管理者→会員→契約前の順に見る） |
| `lib/register.js` | 登録（IDトークンの確認、招待の使用、会員メニューへの切り替え） |
| `lib/signup.js` | 申し込み（Stripeの支払い画面をつくる）と、支払いのあとのページ |
| `lib/liff-signup-page.js` | 申し込みページの中身（料金・大事な条件・規約への同意） |
| `lib/karte.js` | 事業所カルテ（事業所・求人・スタッフの声）の読み書きと、頭脳に渡す求人の情報 |
| `lib/admin.js` | カルテのページから呼ばれる窓口（管理者だけ。原稿づくりをバッチに出し、確認のたびに受け取る） |
| `lib/revisions.js` | 会員の［ジョブメドレー管理］（原稿の見直しの依頼・案・確認・反映待ち・反映済み） |
| `lib/member-api.js` | 会員ページから呼ばれる窓口（自分の契約の分だけ返す） |
| `lib/liff-mypage.js` / `public/mypage.js` | 会員ページの中身と動き |
| `lib/card.js` / `api/card.js` | カードの変更（期限つきリンク → Stripeのカスタマーポータル）と、代表者へのお知らせ |
| `lib/cron.js` / `api/cron/brain.js` | 定期実行（バッチに出した頭脳の仕事を受け取る） |
| `lib/liff-admin-page.js` / `public/karte.js` | カルテのページの中身と動き |
| `lib/brain/` | 頭脳（Claude API・バッチ・原稿づくり・仕事の記録と受け取り） |
| `lib/legal.js` | 規約などのページ（`TERMS_VERSION`、ページの書き出し） |
| `lib/markdown.js` | 規約などのページ用の小さなMarkdown変換 |
| `docs/legal/` | 利用規約・プライバシーポリシー・特定商取引法に基づく表記の文章 |
| `lib/stripe.js` | Stripeとのやりとり（料金・税率を探す、支払い画面、通知の署名の確認） |
| `lib/stripe-webhook.js` | Stripeからの通知（支払い完了・支払い失敗・解約） |
| `lib/liff-page.js` | 登録ページの中身 |
| `lib/replies.js` | 契約前メニューの文面 |
| `lib/invite.js` | 招待リンクの合言葉と、LINEのリンクのつくり方 |
| `lib/store.js` | データベースの読み書き |
| `lib/migrate.js` | データベースの表のつくり（版ごと） |
| `lib/line.js` | LINEとのやりとり（署名・返信・プッシュ・プロフィール・リッチメニュー・IDトークンの確認） |
| `scripts/build.js` | ビルドのたびに規約などのページを書き出し、本番デプロイのときは表を最新の版にそろえ、会員用リッチメニューを最新にする（`vercel.json` の buildCommand） |
| `lib/richmenu.js` | 会員用リッチメニュー（ボタンの位置と動き、登録と切り替え） |
| `assets/richmenu-member.png` | 会員用リッチメニューの画像（2500×1686）。`python3 scripts/make_richmenu_image.py` でつくり直せる |
| `test/` | 自動テスト（`npm test`。データベースはPGliteで本物と同じPostgresを使う） |

## 環境変数（Vercel → Settings → Environment Variables）

| 名前 | 中身 |
| --- | --- |
| `LINE_CHANNEL_SECRET` | チャネルシークレット（LINE Developers → チャネル基本設定） |
| `LINE_CHANNEL_ACCESS_TOKEN` | チャネルアクセストークン（長期）（LINE Developers → Messaging API設定 → 発行） |
| `DATABASE_URL` ほか | VercelとNeonをつないだときに自動で入る（手で入れない） |
| `ADMIN_LINE_USER_IDS` | 管理者のLINEのユーザーID（U から始まる）。複数ならカンマ区切り。LINE Developers → チャネル基本設定のいちばん下「あなたのユーザーID」 |
| `LIFF_ID` | 登録ページ（LIFF）のID。これがないと招待をつくれない（LINE Developers → LINEログインのチャネル → LIFF） |
| `LIFF_ADMIN_ID` | カルテのページ（管理用LIFF）のID。同じLINEログインのチャネルに、管理用のLIFFをもう1つ追加してつくる（エンドポイントは https://（ドメイン）/api/liff/admin） |
| `ANTHROPIC_API_KEY` | 頭脳（Claude API）のキー。Secretで入れる（チャットには貼らない） |
| `BRAIN_CREATIVE_MODEL` など | ふだんは不要（モデルを切り替えるときだけ。`lib/brain/models.js` を参照） |
| `LIFF_SIGNUP_ID` | 申し込みページ（LIFF）のID。同じLINEログインのチャネルに、申し込み用のLIFFをもう1つ追加してつくる |
| `LIFF_MYPAGE_ID` | 会員ページ（LIFF）のID。同じLINEログインのチャネルに、会員ページ用のLIFFを追加してつくる（エンドポイントは https://（ドメイン）/api/liff/mypage） |
| `STRIPE_SECRET_KEY` | Stripeのシークレットキー（テスト中はテスト環境のキー、リリース時に本番のキーに差し替え）。秘密の値なので「Secret」で入れる |
| `STRIPE_WEBHOOK_SECRET` | Stripeの通知の署名シークレット（Stripe → Webhook → このサーバーの送信先 → 署名シークレット）。秘密の値なので「Secret」で入れる |
| `LINE_LOGIN_CHANNEL_ID` | ふだんは不要（LIFF IDの前半から取る） |
| `MEMBER_RICHMENU_ID` | ふだんは不要（デプロイのときに登録したIDをデータベースに残す）。別のメニューを使いたいときだけ |
| `RELEASED` | リリース後に `true` にする。契約前メニューの返事をWebhookが送るようになる |
| `SCHEDULING_URL` | 打ち合わせの日程を選ぶページのURL（入れると、支払いのあとのお知らせに足す） |
| `REVISION_DAILY_LIMIT` / `REVISION_MONTHLY_LIMIT` | ふだんは不要（会員の改善案の依頼の上限。ふだんは1日3回・1か月20回） |
| `BRAIN_CREATIVE_FALLBACK_EFFORT` | ふだんは不要（最大品質で切れたときにつくり直す設定。ふだんは xhigh。空にすると、つくり直さない） |
| `CRON_SECRET` | 入れると、定期実行の入口をVercelの定期実行だけに絞る（なくても動く） |
| `SIGNUP_URL` | ふだんは不要（`LIFF_SIGNUP_ID` から申し込みページのURLをつくる） |

キーはチャットやコードには書かず、Vercelの環境変数にだけ入れてください。

## データベース

- 表：`organizations`（契約）、`facilities`（事業所）、`line_users`（LINEの友だち。会員なら契約と役割）、`invites`（招待。`code` 列は招待リンクの合言葉）、`settings`（仕組みの設定。会員用リッチメニューのID、Stripeのポータルの設定IDなど）、`job_postings`・`staff_voices`・`manuscripts`・`brain_jobs`（カルテと原稿）、`revision_requests`（会員の見直しの依頼）、`card_links`（カードの変更の期限つきリンク）
- 表を変えるときは `lib/migrate.js` の末尾に新しい版を足す（本番に入った版は書き換えない）。本番にpushすると、デプロイのときに自動で入る
- 中身は Vercel → Storage → medihomini-db →［データエディタ］で見られる

## つなぎ方

1. Vercelでこのリポジトリを読み込む（https://vercel.com/new ）。Framework Presetは「Other」のままでよい
2. 環境変数を入れて、再デプロイする
3. LINE公式アカウントの管理画面（https://manager.line.biz/ ）→ 右上［設定］→［Messaging API］→［Messaging APIを利用する］。プロバイダーは「株式会社OMINAS」
4. LINE Developers（https://developers.line.biz/console/ ）→ チャネル →［Messaging API設定］→ Webhook URLに `https://（Vercelのドメイン）/api/webhook` を入れて［検証］。「成功」と出ればつながっている
5. リリース前でも「Webhookの利用」をオンにしてよい（契約前メニューの4つにはWebhookは返さないので、応答メッセージと二重にならない）。会員登録や管理者のコマンドを試せる
6. 登録ページ（LIFF）：LINE Developers → プロバイダー「株式会社OMINAS」→ 新しいチャネル「LINEログイン」→ ［LIFF］タブで追加（サイズ Full、エンドポイントURL `https://（Vercelのドメイン）/api/liff/register`、Scope は openid と profile、友だち追加オプション On (Aggressive)）。チャネル基本設定の「リンクされたLINE公式アカウント」にメディホー miniを選び、チャネルを「公開済み」にする。できたLIFF IDを環境変数 `LIFF_ID` に入れて再デプロイ
7. リリース時は、環境変数 `RELEASED` を `true` にして、応答設定の「応答メッセージ」をオフにする

## テスト

```
npm test
```
