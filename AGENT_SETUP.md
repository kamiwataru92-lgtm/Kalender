# 🤖 AIエージェント（Muse など）との連携

Muse などのAIエージェントが、Gmail や大学のポータルで見つけた予定・課題の締切を、Kalender に自動で書き込めるようにする機能です。

- AIが書き込めるのは「予定」と「やること」だけです。自分で入力した項目は、AIからは変更・削除できません。
- AIが追加したものには `🤖 Gmail` のような印が付きます。画面で日付を動かしたり編集したりしても、AIが次に同じ情報を送ってきたときに上書きされることはありません（元の情報が変わったとき、たとえば締切の延長のときだけ更新されます）。
- 連携キーは、Kalender の画面からいつでも無効にできます。

## 1. サーバーの準備（最初の1回だけ）

AIからの書き込みをサーバー（Vercel）が Firebase に保存するため、Firebase の「サービスアカウントの秘密鍵」を Vercel に登録します。

1. [Firebase コンソール](https://console.firebase.google.com/) で `kalender-abab5` を開く
2. 左上の ⚙️ →「プロジェクトの設定」→「サービス アカウント」タブ
3. 「新しい秘密鍵を生成」→「キーを生成」で JSON ファイルがダウンロードされる
4. [Vercel](https://vercel.com/) で Kalender のプロジェクトを開き、「Settings」→「Environment Variables」
5. 次の値を追加して「Save」
   - Key：`FIREBASE_SERVICE_ACCOUNT`
   - Value：ダウンロードした JSON ファイルの中身をまるごと（`{` から `}` まで）貼り付け
6. 「Deployments」→ いちばん上の「…」→「Redeploy」

> ⚠️ この JSON は Firebase を自由に操作できる「合鍵」です。Vercel 以外（チャット、GitHub、メールなど）には絶対に貼らないでください。貼ったら、ダウンロードしたファイルは削除して大丈夫です。
> もし漏れてしまったら、同じ画面の「サービス アカウント」→ Google Cloud の「鍵を管理」から、その鍵を削除してください。

`FIREBASE_PROJECT_ID` と `ALLOWED_ORIGIN` は、AI献立提案（AI_SETUP.md）で設定済みのものをそのまま使います。

## 2. 連携キーを発行する

1. Kalender を開いて Google でログイン
2. 「🏠 生活」タブのいちばん下の「🤖 AIエージェント連携」→「連携キーを発行」
3. 表示された **連携キー**（`kal_…`）と **Museに送る文** をコピー

連携キーはこのときだけ表示されます。なくしたら「キーを作り直す」で新しく発行してください（古いキーは使えなくなります）。

## 3. Muse に頼む

1. Muse に「Museに送る文」を送る（キーは入っていません）
2. Muse がコネクタを作ってキーを聞いてきたら、**Muse の安全な入力欄** に連携キーを貼る（チャット欄には貼らない）
3. Muse に Gmail と大学のポータルを見る許可を出す

あとは Muse が定期的に確認して、Kalender に追加してくれます。ログイン中の Kalender にはリアルタイムで反映されます。

## API（AI・開発者向け）

説明（OpenAPI）：`https://kalender-five-ruby.vercel.app/api/agent/openapi`

| | 内容 |
|---|---|
| `GET /api/agent/summary?from=&to=` | 期間内の予定・やること・時間割 |
| `POST /api/agent/events` | 予定の追加・更新・削除（`externalId` で重複を防ぐ） |
| `POST /api/agent/todos` | やること（締切）の追加・更新・削除 |

認証は `Authorization: Bearer kal_…`。1回に50件まで。日付・時刻は日本時間。
