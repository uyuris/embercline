# CLI の詳細

[English](cli.md) | [README](../README.ja.md)

`install.sh` が配置する CLI の詳細です。送信する内容・書き込むファイル・導入とアンインストールの手順は [README](../README.ja.md) に記載しています。

## 登録するフックのコマンド

`install.sh` は、次のコマンドを `Stop` フック `hooks.embercline` として `hooks.json` に登録します。

```text
PATH="$PATH":'<node のディレクトリ>':'<node の実体のディレクトリ>' node '.../embercline-hook.mjs' --hook
```

- フックは、ターンが終わるたびに、直近 60 分のすべての会話の未送信の観測をバックグラウンドで送信します。
- `<node のディレクトリ>` は導入時の `PATH` で `node` が見つかった場所、`<node の実体のディレクトリ>` はシンボリックリンクを解決した後の `node` がある場所です。同じ場所のときは 1 つだけ書き込みます。一方が後で削除されても、残った場所の `node` で動作します。
- これらを `PATH` の末尾に加えるため、`PATH` に `node` が含まれない `cron` や `launchd` からの実行でもフックが動作します。`PATH` に `node` があるときは、そちらを優先します。
- `hooks.json` がシンボリックリンクの場合は、リンクと権限を保ったまま、リンク先のファイルを更新します。
- 登録するコマンドには、導入先と `node` のディレクトリのローカルの絶対パスが含まれます。dotfiles などの公開リポジトリで管理している場合は、差分を確認してください。

`--no-hook` を付けると、CLI スクリプト・`config.json`・`state.json` を配置し、フックは登録しません。すでに `hooks.embercline` が登録されているときは、その項目だけを取り除きます。登録の有無は、`--status` の出力の `stop_hook_registered` で確認できます。

フックを登録していないときも、モードのフラグを付けずに CLI を実行すると、未送信の観測が送信されます。一時停止では `hooks.json` が変わるため、その時点で未送信の応答は除外されます（次の節の条件 5）。

フックの登録より前の応答は、登録した後に送信されません（条件 10）。登録する前にこの方法で CLI を実行した会話では、登録の後の最初の応答も、`hooks.json` の変化により除外されます（条件 5）。

## 送信しない応答

CLI は `transcript.jsonl` を、末尾から前回処理した位置まで遡って読み取ります。前回の位置が無ければ 60 分前まで読み取ります（1 回の上限は 8 MiB）。次の応答は送信しません。

1. 会話の最初の応答（`first_turn`）
2. モデルを変更した直後の応答（effort の変更を含む）
3. `<USER_SETTINGS_CHANGE>` の直後の応答
4. 総入力トークン数（`transcript.jsonl` の `input_tokens + cache_read_tokens`）が減少した応答と、0 以下の応答
5. 次の 4 つの設定ファイルのどれかの内容が前回の実行から変わったときの、未送信の応答すべて: `.gemini/antigravity-cli/settings.json`・`.gemini/config/config.json`・`.gemini/config/hooks.json`・`.gemini/config/mcp_config.json`。比較には手元で計算した SHA-256 を使います。`.gemini/antigravity-cli/settings.json` が JSON オブジェクトのときは、最上位の `showFeedbackSurvey`・`title`・`trustedWorkspaces` と、キーの順・空白の違いを比較に含めません。
6. 60 分より前の応答と、時刻が異常に未来の応答
7. 前回のリクエストからの経過時間が `0..3600` 秒の範囲外の応答
8. モデル名が[観測の項目](harnesses-and-api.ja.md#観測の項目)の形式に一致しない応答
9. 不正な行または読み取りの上限により、直前の応答を確認できない応答
10. `state.json` に記録した導入時刻より前の応答（`before_install`）。`Stop` フックを新しく登録すると、導入時刻はその時刻に変わります
11. 直前の総入力が 4,100 トークン以下の応答（`input_too_short`）。理由は[観測の項目](harnesses-and-api.ja.md#観測の項目)に記載しています。

## 送信状況の項目

```sh
embercline --status
```

```json
{
  "client_version": "0.2.0",
  "endpoint_url": "https://embercline.uyuris.dev",
  "stop_hook_registered": true,
  "last_send": {
    "attempted_epoch": 1797908400,
    "ok_epoch": 1797908400,
    "result": "ok",
    "http_status": 200,
    "sent": [
      { "model": "gemini-4-neon", "gap_bucket_seconds": [0, 60], "hits": 2, "total": 2 },
      { "model": "gemini-4-neon", "gap_bucket_seconds": [1500, 1560], "hits": 1, "total": 1 }
    ],
    "server_version": "0.2.0"
  },
  "last_record": null,
  "recent": {
    "window_minutes": 60,
    "conversations": 1,
    "sent_steps": 3,
    "pending_observations": 0,
    "oldest_pending_age_seconds": null,
    "excluded_steps": { "first_turn": 1 }
  }
}
```

- `client_version` — 導入済みの CLI のバージョンです。`--version` でも同じ値を表示します。
- `last_send` — 最後に試行した送信の結果です（試行が無ければ `null`）。`result` は `ok`・`http_error`・`network_error` のいずれか、`ok_epoch` は最後に成功した時刻で、その後に失敗しても保持されます。`sent` は、その実行で受理された観測の、モデルと 1 分ごとの経過時間の区間別の内訳です。`gap_bucket_seconds` は区間の `[開始, 終了]`（秒）、`hits` はヒットした件数、`total` は観測の件数です。区間は、分解能 1 分の Web 画面・API と同じです。受理された観測が無ければ `[]` です。`server_version` は、サーバーが配布している CLI のバージョンで、最後に受け取った値です（受け取っていなければ `null`）。その後に送信が失敗しても保持されます。
- `last_record` — 最後に実行した `--record`（`--detach` を含む）の送信結果です（無ければ `null`）。項目は 5 つで、`result`・`http_status`・`attempted_epoch`・`ok_epoch` は `last_send` と同じ意味です。`sent_count` は、観測が受理されたとき `1`、それ以外は `0` です。`--record` がターンを送信しなかったとき、`result` は `skipped` になります。`--test-send` は含みません。
- `recent` — 直近 60 分以内に更新されたトランスクリプトの集計です。`sent_steps` は保存済みカーソルまでのステップのうち除外されなかった件数、`pending_observations` は未送信の件数、`excluded_steps` は除外したステップの理由別の件数です。会話の最初の応答は、経過時間の起点となる前回のリクエストが無いため、`first_turn` として集計され、送信されません。

`--version` は、導入済みの CLI のバージョンだけを表示します。通信も状態の読み書きも行いません。

## 送信内容の事前表示

パスを付けない `--dry-run` は、同梱 CLI の既定実行で送信される観測を、リクエスト本文の形で表示します。通信もファイルへの書き込みも行いません。

```sh
embercline --dry-run
```

```json
{
  "endpoint_url": "https://embercline.uyuris.dev",
  "evaluated_at": 1797908460,
  "pending_observations": 2,
  "batches": [
    {
      "observations": [
        {
          "model": "gemini-4-neon",
          "gap_seconds": 420,
          "age_seconds": 480,
          "cache_hit": true,
          "context_tokens_band": "32k_128k"
        },
        {
          "model": "gemini-4-neon",
          "gap_seconds": 420,
          "age_seconds": 60,
          "cache_hit": true,
          "context_tokens_band": "32k_128k"
        }
      ]
    }
  ],
  "excluded_steps": {
    "first_turn": 1
  }
}
```

- `batches` — 送信する順のリクエスト本文です。1 件につき観測は 64 件以内で、未送信が無ければ `[]` です。
- `evaluated_at` — `age_seconds` の計算に使った時刻（Unix epoch 秒）です。実際の送信では、送信する時刻から計算し直します。
- `pending_observations`・`excluded_steps` — `batches` に含まれる観測の件数と、まだ処理していないステップのうち除外したものの理由別の件数です。
- `endpoint_url` — 送信先です（未設定なら `null`）。

パスを付けた `--dry-run` は、そのトランスクリプトの応答ごとの判定結果を表示します。手元での診断用の出力で、会話 ID を含みます。`--help` は、通信や状態ファイルの読み書きをせずに、全モードとオプションを表示します。

```sh
embercline --dry-run /path/to/transcript.jsonl
embercline --help
```

## プロキシ

環境変数 `HTTPS_PROXY`・`HTTP_PROXY`・`NO_PROXY`（小文字の名前も可）が設定されているとき、CLI は送信と取得のすべての通信でこれらを参照します。プロキシを使うには、Node.js 22.21.0 以上の 22 系、または 24.0.0 以上が必要です。

## 更新

導入のコマンドをもう一度実行します。

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

リポジトリを取得して導入した場合は、更新したリポジトリで `sh client/install.sh --url "https://embercline.uyuris.dev"` を実行します。正常な `state.json` はそのまま引き継がれ、送信済みの観測は再送されません。内容が不正な `state.json` や形式の異なる `state.json` は、その時点を導入時刻として作り直され、その旨が 1 行表示されます。

導入済みの CLI とサーバーのバージョンが異なる場合、モードのフラグを付けない実行・`--read-only`・`--record` では、両方のバージョンと更新のコマンドが標準エラーに 1 行表示されます。`--status` は、最後の送信で保存した `server_version` が導入済みのバージョンと異なるとき、通信せずに同じ 1 行を表示します。コマンドには `config.json` に保存されたサーバーの URL が使われ、自動送信を停止しているときは `--no-hook` が付きます。`Stop` フック・`--send`・`--record --detach` では表示されないため、自動送信だけを使う場合は、`--status` でバージョンの違いを確認できます。バージョンは手元で比較し、CLI のバージョンはサーバーへ送信しません。`User-Agent` は常に `embercline-client` で、バージョン・OS・ランタイムの情報を含みません。
