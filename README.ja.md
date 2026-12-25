# Embercline

[English](README.md)

Embercline は、`agy`（Antigravity CLI）のプロンプトキャッシュが、どれだけ時間を空けたときに残っていたかを実測値で示します。直近 60 分の観測を、前回のリクエストからの経過時間とモデルごとに、地域別と、直前のターンのコンテクストサイズ別に集計します。

Web 画面: [https://embercline.uyuris.dev](https://embercline.uyuris.dev)

`agy` のプロンプトキャッシュは、提供側が管理する暗黙キャッシュです。保持時間は負荷に応じて変動し、リアルタイムの保持時間を返す指標はありません。席を外したあとに長い会話を再開する前に、Web 画面で、モデルの地域別とコンテクストサイズ別の図を確認すると、そのまま継続するか、要約して新しいセッションを始めるかの判断に使えます。

Web 画面は、導入しなくても閲覧できます。CLI を導入すると、`agy` の会話から観測を送信するフックが登録されます。送信する内容と、手元に書き込む内容は、次の 2 つの節のとおりです。

## 送信するデータと保存期間

フックは `agy` のターンが終わるたびに、応答ごとに次の 5 項目を送信します。

| 項目 | 内容 |
|---|---|
| `model` | モデル名 |
| `gap_seconds` | 同じ会話の前回のリクエストの開始から、今回のリクエストの開始までの秒数 |
| `age_seconds` | 応答から送信までの秒数 |
| `cache_hit` | 直前の総入力の過半をキャッシュから読めたかどうか |
| `context_tokens_band` | 直前の総入力トークン数の区分（4 段階） |

- **送信しない項目**: プロンプト本文・トークン数の値・ファイルパス・会話 ID・利用者識別子・ローカル設定のハッシュ。
- **地域**: サーバーは接続元の大陸を 4 地域（`APAC`・`NAM`・`EUR`・`OTHER`）に変換します。IP アドレスは保存しません。
- **保存期間**: サーバーは観測を 60 分間保持します。60 分を過ぎた観測は読み出しの対象から外れ、上書きされます。

会話の最初の応答など、キャッシュの計測に使えない応答は送信しません。条件は[送信しない応答](docs/cli.ja.md#送信しない応答)に記載しています。

## 手元に書き込むファイル

1. `~/.local/share/embercline/{filter.mjs,embercline-hook.mjs,install.sh}`（`EMBERCLINE_INSTALL_DIR`）— CLI スクリプトと、アンインストールに使う導入スクリプトの複製
2. `~/.local/bin/embercline` — `embercline-hook.mjs` へのシンボリックリンク。`EMBERCLINE_INSTALL_DIR` で別の導入先を指定したときは作りません。同じ名前の別のファイルやリンクがすでにあるときは、何も書き換えずに終了します。
3. `~/.config/embercline/config.json`（`EMBERCLINE_CONFIG_FILE`、権限 `0600`）— 接続先 URL 設定
4. `~/.gemini/config/hooks.json`（`AGY_HOOKS_FILE`）— `agy` のターンが終わるたびに CLI をバックグラウンドで実行する `Stop` フック `hooks.embercline` を登録します。ほかのフックは保持します。`--no-hook` を付けると登録しません。詳細は[登録するフックのコマンド](docs/cli.ja.md#登録するフックのコマンド)に記載しています。
5. `~/.local/state/embercline/state.json`（`EMBERCLINE_STATE_FILE`、権限 `0600`）— 導入時刻・会話別カーソル・ローカル設定ハッシュ・最後の送信結果を保存します。導入時刻より前の応答は送信されません。`Stop` フックを新しく登録すると、導入時刻はその時刻に変わります。
6. `~/.local/state/embercline/record-status.json`（`state.json` と同じディレクトリ、権限 `0600`）— 最後に実行した `--record` の送信結果です。`--record` を使ったときに書き込まれます。モデル名・経過秒・トークン数・ヒット判定は含みません。
7. `~/.local/state/embercline/record-conversations.json`（`state.json` と同じディレクトリ、権限 `0600`）— 会話ごとの前回の応答の記録です。`--record` を使ったときに書き込まれます。会話名の SHA-256・リクエストの開始時刻・モデル名・総入力トークン数を含みます。60 分を過ぎた記録は、次の書き込みのときに削除されます。

書き込み先を変えるときは、かっこ内の環境変数に絶対パスを指定します。`/` で始まらない値を指定すると、`install.sh` は何も書き換えずに終了します。

## 導入

macOS・Linux などの POSIX 環境と Node.js 22 以上が必要です。Windows ネイティブ環境には対応していません。次のいずれかの方法で導入します。

この文書の例の `embercline` は `~/.local/bin/embercline` です。`~/.local/bin` が `PATH` に無いときや、`EMBERCLINE_INSTALL_DIR` で別の導入先を指定したときは、`embercline` の代わりに `node <導入先>/embercline-hook.mjs` を実行します。

**リリースタグを取得し、コードを確認してから導入する:**

```sh
git clone --branch v0.2.0 --depth 1 https://github.com/uyuris/embercline.git
cd embercline
sh client/install.sh --url "https://embercline.uyuris.dev"
```

`sh client/install.sh --help` は、導入せずにオプションと書き込み先を表示します。

**配信スクリプトを実行する:**

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

**自動送信を有効にする前に、送信内容を確認する:**

1. `Stop` フックを登録せずに導入します。

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev" --no-hook
```

2. `agy` で何ターンか実行してから、送信予定のリクエスト本文を表示します。通信もファイルへの書き込みも行いません。出力の内容は[送信内容の事前表示](docs/cli.ja.md#送信内容の事前表示)に記載しています。

```sh
embercline --dry-run
```

3. `Stop` フックを登録します。

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev"
```

導入が完了すると、送信先 URL、送信する項目と送信しない項目、アンインストールと送信状況の確認に使うコマンドが表示されます。

## 送信状況の確認

`agy` のターンが終わったあとに実行すると、手元の送信状況を表示します。通信もファイルへの書き込みも行いません。

```sh
embercline --status
```

`last_send.result` が `ok` なら、最後の送信は受理されています。`recent.pending_observations` は未送信の観測の件数です。すべての項目は[送信状況の項目](docs/cli.ja.md#送信状況の項目)に記載しています。

## 一時停止・更新・アンインストール

**自動送信の一時停止:** `hooks.embercline` の項目だけを取り除き、CLI と設定は残します。再開するときは、同じコマンドを `--no-hook` なしで実行します。停止している間の応答は、再開した後も送信されません。

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev" --no-hook
```

**更新:** 導入のコマンドをもう一度実行します。自動送信を停止しているときは `--no-hook` を付けます。詳細は[更新](docs/cli.ja.md#更新)に記載しています。

**アンインストール:** 通信は行いません。上に挙げたファイルと、`hooks.json` 内の `hooks.embercline` の項目だけを削除します。

```sh
sh ~/.local/share/embercline/install.sh --uninstall
```

手動で削除する場合は、`~/.local/share/embercline`・`~/.local/bin/embercline`・`~/.config/embercline/config.json`・`~/.local/state/embercline` および `~/.gemini/config/hooks.json` 内の `hooks.embercline` キーを削除してください。

## ドキュメント

- [CLI の詳細](docs/cli.ja.md) — 登録するフック、送信しない応答、送信状況と事前表示の出力、更新
- [ハーネスと HTTP API](docs/harnesses-and-api.ja.md) — スクリプトからの集計 JSON の取得と、CLI から `agy` のログを読めない環境からの送信
- [セルフホストとローカル開発](docs/self-hosting.ja.md)

## Issues と Pull Requests

このリポジトリは一方向同期の公開ソースミラーです。

- **Pull Requests**: 一方向同期のミラーのため、受け付けていません。フォークと改変は、MIT License の条件の範囲で自由に行えます。
- **Issues**: 不具合報告やフィードバックの参考確認先として開放しています。個別の回答や対応は保証していません。

## ライセンス

[MIT License](LICENSE)
