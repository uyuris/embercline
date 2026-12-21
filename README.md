# Embercline

Prompt-cache hit-rate statistics for `agy` (Antigravity CLI), aggregated by elapsed-time bucket, model, and region and available via a Web view, bundled CLI, and HTTP API.

`agy`（Antigravity CLI）のプロンプトキャッシュ実測ヒット率を経過時間バケット・モデル・地域別に集計し、Web 画面と同梱 CLI・HTTP API で参照できるツールです。

Web view: [https://embercline.uyuris.dev](https://embercline.uyuris.dev)

[English](#english) | [日本語](#日本語)

---

<a id="english"></a>
## English

### Overview

`agy` uses a provider-managed implicit prompt cache whose retention varies with server load, and the provider does not expose a real-time retention metric. Embercline aggregates observations from the last 60 minutes by elapsed time since the previous request and returns per-bucket statistics (`hit_rate`, `hits`, `total`, `trend_delta`).

- **Interactive sessions (Web view)**: Before resuming a long conversation after stepping away, check your model and region at [https://embercline.uyuris.dev](https://embercline.uyuris.dev) to decide whether to continue the thread or summarize and start a fresh session.
- **Harnesses and scripts (CLI / HTTP API)**: Fetch `WeatherSnapshot` JSON from the bundled CLI or HTTP API and use the bucket statistics in your own scheduling or session-rotation logic.

---

### Requirements & Setup (`install.sh`)

- **Supported environment**: POSIX environments (macOS, Linux, etc.) with Node.js 24+. `client/install.sh` does not support native Windows.
- You can either clone a tagged release to inspect the code before installing, or run the hosted install script directly.

**Clone a release tag and inspect first:**

```sh
git clone --branch v0.1.0 --depth 1 https://github.com/uyuris/embercline.git
cd embercline
sh client/install.sh --url "https://embercline.uyuris.dev"
```

**Hosted one-liner:**

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

To inspect options and target paths before running, pass `--help`:

```sh
sh client/install.sh --help
```

For a local development server (`pnpm dev:worker`):

```sh
sh client/install.sh --url "http://127.0.0.1:8787"
```

**Paths written by `install.sh` and at runtime (4 paths):**

1. `~/.local/share/embercline/{filter.mjs,embercline-hook.mjs}` (`EMBERCLINE_INSTALL_DIR`) — CLI scripts
2. `~/.config/embercline/config.json` (`EMBERCLINE_CONFIG_FILE`) — server URL configuration
3. `~/.gemini/config/hooks.json` (`AGY_HOOKS_FILE`) — by default, registers `hooks.embercline` as a `Stop` hook (`node ".../embercline-hook.mjs" --hook`) that sends observations in the background at the end of each `agy` turn. Pass `--no-hook` to install only the CLI scripts and `config.json` without reading or modifying `hooks.json`.
4. `~/.local/state/embercline/state.json` (`EMBERCLINE_STATE_FILE`) — created at runtime to store per-conversation cursors and the local settings hash.

**Uninstall:**

Run the installer with `--uninstall` (`--url` is not required; removes the 4 paths above and only the `hooks.embercline` entry in `hooks.json`, keeping other hooks intact):

```sh
sh client/install.sh --uninstall
```

Or remove manually: delete `~/.local/share/embercline`, `~/.config/embercline/config.json`, `~/.local/state/embercline`, and the `hooks.embercline` key from `~/.gemini/config/hooks.json`.

**Where setup ends by use case:**

- **Interactive `agy` users** (sending observations and reading the Web view): setup is complete after running `install.sh`; no further CLI commands are required.
- **Harness / script users**: call the CLI or HTTP API below to retrieve `WeatherSnapshot` JSON.

---

### Fetching Snapshot JSON

#### 1. Bundled CLI (default: send unsent observations and fetch)

```sh
node ~/.local/share/embercline/embercline-hook.mjs --resolution 5 --window 60 --region APAC
```

Reads `agy` transcripts updated within the last 60 minutes (or a specific file via `--transcript <path>`). If unsent observations are found, it sends them to `POST /api/v1/observations` and prints the returned `WeatherSnapshot` JSON to `stdout` in the same round trip; if 0 observations are pending, it fetches `GET /api/v1/weather` and prints the same JSON format. Cursors in `state.json` advance only after HTTP `2xx` responses, so failed deliveries remain eligible for retry on the next run. It shares `state.json` with the `Stop` hook and does not read `stdin`.

#### 2. Read-only fetch without sending (`--read-only` / `curl`)

For environments without `agy` logs or when you only want to retrieve statistics without sending observations:

```sh
EMBERCLINE_URL="https://embercline.uyuris.dev" \
  node ~/.local/share/embercline/embercline-hook.mjs --read-only --resolution 5 --window 60 --region APAC
```

`--read-only` does not read transcripts or read/write `state.json`. You can also query the HTTP endpoint directly:

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?resolution=5&window=60&region=APAC"
```

#### 3. Local inspection (`--dry-run`) and CLI options (`--help`)

Evaluate a transcript locally without sending or modifying `state.json`, or print all modes and options without network or state access:

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run /path/to/transcript.jsonl
node ~/.local/share/embercline/embercline-hook.mjs --help
```

#### `WeatherSnapshot` JSON Example & Fields

Example output for `--resolution 5 --window 60 --region APAC` (showing 2 of the 12 buckets spanning `0..3600` seconds):

```json
{
  "generated_at": "2026-12-21T03:00:00.000Z",
  "window_minutes": 60,
  "resolution_minutes": 5,
  "filters": {
    "model": null,
    "region": "APAC",
    "route": null
  },
  "available_models": ["gemini-4-neon", "gemini-4-carbon"],
  "available_regions": ["APAC", "NAM", "EUR"],
  "available_routes": ["agy-cli"],
  "total_samples": 412,
  "overall_hit_rate": 0.784,
  "overall_trend_delta": -0.042,
  "series": [
    {
      "model": "gemini-4-neon",
      "region": "APAC",
      "route": "agy-cli",
      "total_samples": 268,
      "buckets": [
        {
          "gap_min_seconds": 0,
          "gap_max_seconds": 300,
          "hits": 91,
          "total": 96,
          "earlier_hits": 46,
          "earlier_total": 48,
          "recent_hits": 45,
          "recent_total": 48,
          "hit_rate": 0.9479,
          "trend_delta": -0.0208
        },
        {
          "gap_min_seconds": 1800,
          "gap_max_seconds": 2100,
          "hits": 11,
          "total": 24,
          "earlier_hits": 8,
          "earlier_total": 12,
          "recent_hits": 3,
          "recent_total": 12,
          "hit_rate": 0.4583,
          "trend_delta": -0.4167
        }
      ]
    }
  ]
}
```

Key fields and aggregation rules:

- `window_minutes` — Aggregation window length in minutes (`5..60`), covering the current in-progress minute slot plus the preceding `window_minutes - 1` minute slots.
- `resolution_minutes` — Elapsed-time bucket width in minutes (`1..10`).
- **Half-window split**: The recent half covers the latest `floor(window_minutes / 2)` minute slots, and the earlier half covers the older `window_minutes - floor(window_minutes / 2)` minute slots (for odd `window_minutes`, the earlier half has 1 more minute slot than the recent half).
- **Minimum display sample count**: By default (`3` samples, configurable via `EMBERCLINE_MIN_SERIES_SAMPLES`), models or routes with fewer than the threshold observations inside `window_minutes` are omitted from `available_models`, `available_routes`, `available_regions`, `series`, `total_samples`, `overall_hit_rate`, and `overall_trend_delta`.
- `overall_hit_rate` / `overall_trend_delta` — Aggregate hit rate and half-window delta across all included observations.
- `series[].buckets[]`:
  - `gap_min_seconds` / `gap_max_seconds` — Elapsed seconds since the previous request covered by the bucket.
  - `hits` / `total` / `hit_rate` — Hit count, total count, and hit rate over the full `window_minutes`.
  - `earlier_hits` / `earlier_total` — Observations recorded in the older half of `window_minutes`.
  - `recent_hits` / `recent_total` — Observations recorded in the newer half of `window_minutes`.
  - `trend_delta` — `recent_hits / recent_total - earlier_hits / earlier_total` (`null` when either half has 0 observations).

---

### Sent Data & Retention

- **Payload (5 fields)**: `POST /api/v1/observations` accepts `{ model, route, gap_seconds, cache_hit, read_ratio_band }` inside `observation`. `cache_hit` is `true` when `cache_read_tokens` exceeds 50% of `input_tokens + cache_read_tokens` (exact 50% is `false`). Prompt text, file paths, conversation IDs, user identifiers, and local settings hashes are not sent.
- **Model & route normalization**: A single trailing effort suffix matching `-(minimal|low|medium|high|xhigh)` is stripped from `model` after trimming and lowercasing; the resulting base model name must match `^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$` (2–64 characters). `route` must match `^[a-z0-9][a-z0-9._-]{1,31}$` (2–32 characters). Invalid formats or unknown keys return HTTP `400`.
- **Region & 60-minute retention**: The server maps Cloudflare's continent code to 4 regions (`APAC`, `NAM`, `EUR`, `OTHER`) and does not store IP addresses. No external database (D1 / R2) is used; data is held in a 60-minute SQLite ring in a Durable Object, where entries older than 60 minutes are excluded from reads and overwritten.
- **Local exclusion rules**: `client/filter.mjs` reads at most the trailing 256 KiB of `transcript.jsonl` and excludes: (1) the first response of an unrecorded conversation, (2) raw model string change including effort suffix, (3) `<USER_SETTINGS_CHANGE>` between turns, (4) decreased or non-positive total input tokens (`input_tokens + cache_read_tokens`), (5) the first pair after a change in the local SHA-256 hash of 4 settings files (`.gemini/antigravity-cli/settings.json`, `.gemini/config/config.json`, `.gemini/config/hooks.json`, `.gemini/config/mcp_config.json`), (6) turns older than 60 minutes or abnormal future timestamps, (7) elapsed gaps outside `0..3600` seconds, and (8) model names that do not match the base model format after stripping one effort suffix.

---

### API, Self-Hosting & Local Development

- `GET /api/v1/health` — Returns `200 {"ok":true,"service":"embercline"}`.
- `POST /api/v1/observations` — Records one 5-field observation (4 KiB body limit) and returns `{ accepted, normalized_model, region, snapshot }`.
- `GET /api/v1/weather` — Returns `WeatherSnapshot` (`?resolution=1..10&window=5..60&model=...&region=APAC|NAM|EUR|OTHER&route=...`, 20-second cache; returns HTTP `429` or `503` with `Retry-After` when limits are reached).
- `OPTIONS /api/v1/{health,observations,weather}` — Returns `204` with CORS headers (`Access-Control-Allow-Origin: *`).
- **Self-hosting**: `wrangler.jsonc` contains no hardcoded Account ID, Zone ID, or custom domain routes, and sets `"workers_dev": false`. To deploy to your own Cloudflare account:
  - Custom domain: `CLOUDFLARE_ACCOUNT_ID=<account_id> pnpm exec wrangler deploy --domains <your-domain>`
  - Or enable `workers_dev` in your fork's `wrangler.jsonc` and run `pnpm exec wrangler deploy`.
  - Optional environment variables: `EMBERCLINE_MIN_SERIES_SAMPLES` (server, positive integer, default `3`; set to `1` for low-volume private deployments), `VITE_GITHUB_REPO_URL` (Web build time, default `https://github.com/uyuris/embercline`; set to `""` to hide the GitHub link button).

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm dev:worker
```

### Repository Mirror, Issues & Pull Requests

This repository is a one-way public source mirror.

- **Pull Requests**: Direct merges from Pull Requests are not supported. You are free to fork and modify this project under the MIT License.
- **Issues**: Bug reports and feedback may be posted in Issues and are reviewed as reference, without a guarantee of individual responses.

### License

[MIT License](LICENSE)

---

<a id="日本語"></a>
## 日本語

### 概要

`agy` のプロンプトキャッシュは提供側の負荷に応じて保持時間が変動する暗黙キャッシュであり、リアルタイムの保持時間を返す提供側の指標はありません。Embercline は直近 60 分の観測を前回リクエストからの経過時間バケット別に集計し、モデル・地域ごとの実測値（`hit_rate`・`hits`・`total`・`trend_delta`）を返します。

- **対話セッション（Web 画面）**: 席を外したあとに長い会話を再開する前、[https://embercline.uyuris.dev](https://embercline.uyuris.dev) でモデルと地域を確認し、そのまま継続するか要約して新規セッションへ切り替えるかの判断に使えます。
- **ハーネス・スクリプト（CLI / HTTP API）**: 同梱 CLI または HTTP API から `WeatherSnapshot` JSON を取得し、待機やセッション切り替えの制御に組み込めます。

---

### 対応環境と導入手順（`install.sh`）

- **対応環境**: macOS / Linux 等の POSIX 環境＋Node.js 24+。`client/install.sh` は Windows ネイティブ環境には対応していません。
- リリースタグを手元に取得してコードを確認してから導入する方法と、配信スクリプトを直接実行する方法のどちらでも導入できます。

**リリースタグを取得・確認してから導入:**

```sh
git clone --branch v0.1.0 --depth 1 https://github.com/uyuris/embercline.git
cd embercline
sh client/install.sh --url "https://embercline.uyuris.dev"
```

**ワンライナーで導入:**

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

実行前にオプションや書き込み先を確認するには `--help` を指定します。

```sh
sh client/install.sh --help
```

ローカル開発サーバー（`pnpm dev:worker`）向け:

```sh
sh client/install.sh --url "http://127.0.0.1:8787"
```

**`install.sh` および実行時に書き込む 4 パス:**

1. `~/.local/share/embercline/{filter.mjs,embercline-hook.mjs}`（`EMBERCLINE_INSTALL_DIR`）— CLI スクリプト
2. `~/.config/embercline/config.json`（`EMBERCLINE_CONFIG_FILE`）— 接続先 URL 設定
3. `~/.gemini/config/hooks.json`（`AGY_HOOKS_FILE`）— 既定では `agy` の毎ターン終了時にバックグラウンドで観測を送信する `hooks.embercline` `Stop` フック（`node ".../embercline-hook.mjs" --hook`）を登録します。`--no-hook` を付けて実行した場合は `hooks.json` を読み書きせず、CLI スクリプトと `config.json` のみを配置します。
4. `~/.local/state/embercline/state.json`（`EMBERCLINE_STATE_FILE`）— 実行時に作成され、会話別カーソルとローカル設定ハッシュを保存します。

**アンインストール:**

`--uninstall` を指定して実行すると（`--url` 不要）、上記 4 パスおよび `~/.gemini/config/hooks.json` 内の `hooks.embercline` キーのみを削除します（他のフック設定は保持されます）。

```sh
sh client/install.sh --uninstall
```

手動で削除する場合は、`~/.local/share/embercline`・`~/.config/embercline/config.json`・`~/.local/state/embercline` および `~/.gemini/config/hooks.json` 内の `hooks.embercline` キーを削除してください。

**用途別の完了地点:**

- **対話利用のみ**（観測送信と Web 画面閲覧）: `install.sh` の実行で完了です。追加の CLI 実行は不要です。
- **ハーネス・スクリプト連携**: 続けて下の CLI または HTTP API から `WeatherSnapshot` JSON を取得します。

---

### 集計 JSON の取得

#### 1. 同梱 CLI の既定実行（未送信観測の送信つき取得）

```sh
node ~/.local/share/embercline/embercline-hook.mjs --resolution 5 --window 60 --region APAC
```

直近 60 分以内に更新された `agy` トランスクリプト（または `--transcript <path>` 指定ファイル）を読み、未送信の有効観測があれば `POST /api/v1/observations` の同一往復で送信と最新 `WeatherSnapshot` JSON の取得を行います。未送信が 0 件のときは `GET /api/v1/weather` で同一形式の JSON を標準出力へ返します。`state.json` のカーソルは HTTP `2xx` で受理された観測までのみ進むため、送信失敗分は次回実行時に再送対象として残ります。`Stop` フックと同じ `state.json` を参照し、標準入力は読みません。

#### 2. 送信なしの取得のみ（`--read-only` / `curl`）

`agy` ログを持たない環境や、観測を送信せず集計だけ取得したい場合は `--read-only` または `curl` を使います。

```sh
EMBERCLINE_URL="https://embercline.uyuris.dev" \
  node ~/.local/share/embercline/embercline-hook.mjs --read-only --resolution 5 --window 60 --region APAC
```

`--read-only` はトランスクリプトや `state.json` を読み書きせず `GET` のみ実行します。HTTP API を直接呼ぶ場合:

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?resolution=5&window=60&region=APAC"
```

#### 3. 送信前のローカル抽出確認（`--dry-run`）とオプション確認（`--help`）

送信や `state.json` 更新を行わずにローカル抽出結果を確認するコマンドと、通信・状態アクセスを行わずに全モードとオプションを表示するコマンド:

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run /path/to/transcript.jsonl
node ~/.local/share/embercline/embercline-hook.mjs --help
```

#### `WeatherSnapshot` JSON 実例とフィールド説明

`--resolution 5 --window 60 --region APAC` の返却例（`0..3600` 秒の全 12 バケットから 2 件を抜粋）:

```json
{
  "generated_at": "2026-12-21T03:00:00.000Z",
  "window_minutes": 60,
  "resolution_minutes": 5,
  "filters": {
    "model": null,
    "region": "APAC",
    "route": null
  },
  "available_models": ["gemini-4-neon", "gemini-4-carbon"],
  "available_regions": ["APAC", "NAM", "EUR"],
  "available_routes": ["agy-cli"],
  "total_samples": 412,
  "overall_hit_rate": 0.784,
  "overall_trend_delta": -0.042,
  "series": [
    {
      "model": "gemini-4-neon",
      "region": "APAC",
      "route": "agy-cli",
      "total_samples": 268,
      "buckets": [
        {
          "gap_min_seconds": 0,
          "gap_max_seconds": 300,
          "hits": 91,
          "total": 96,
          "earlier_hits": 46,
          "earlier_total": 48,
          "recent_hits": 45,
          "recent_total": 48,
          "hit_rate": 0.9479,
          "trend_delta": -0.0208
        },
        {
          "gap_min_seconds": 1800,
          "gap_max_seconds": 2100,
          "hits": 11,
          "total": 24,
          "earlier_hits": 8,
          "earlier_total": 12,
          "recent_hits": 3,
          "recent_total": 12,
          "hit_rate": 0.4583,
          "trend_delta": -0.4167
        }
      ]
    }
  ]
}
```

主なフィールドと集計仕様:

- `window_minutes` — 集計対象の時間幅（分、`5..60`）。現在進行中の分スロットと直前 `window_minutes - 1` 分スロットの合計 `window_minutes` 個を対象とします。
- `resolution_minutes` — 経過時間バケットの幅（分、`1..10`）。
- **前後半期の分割**: 後半半期は直近 `floor(window_minutes / 2)` 分スロット、前半半期は古い側 `window_minutes - floor(window_minutes / 2)` 分スロットです（`window_minutes` が奇数の場合は前半半期が 1 分スロット多くなります）。
- **最小表示サンプル数**: 既定 `3` 件（環境変数 `EMBERCLINE_MIN_SERIES_SAMPLES` で変更可能）未満のモデル・ルートは、`window_minutes` 内の集計結果（`available_models`・`available_routes`・`available_regions`・`series`・`total_samples`・`overall_hit_rate`・`overall_trend_delta`）に含まれません。
- `overall_hit_rate` / `overall_trend_delta` — 集計対象の全観測に対するヒット率と前後半期の差分。
- `series[].buckets[]`:
  - `gap_min_seconds` / `gap_max_seconds` — 前回リクエストからの経過秒区間。
  - `hits` / `total` / `hit_rate` — 時間幅全体のヒット数・総数・ヒット率。
  - `earlier_hits` / `earlier_total` — `window_minutes` の前半半期（古い側の半期）に記録された観測数。
  - `recent_hits` / `recent_total` — 後半半期（直近側の半期）に記録された観測数。
  - `trend_delta` — `recent_hits / recent_total - earlier_hits / earlier_total` のヒット率差分（いずれかの半期が 0 件のときは `null`）。

---

### 送信データと保存期間

- **送信項目（5 項目）**: `POST /api/v1/observations` の `observation` は `{ model, route, gap_seconds, cache_hit, read_ratio_band }` の 5 項目のみを受け付けます。`cache_hit` はキャッシュ読取トークンが `input_tokens + cache_read_tokens` の 50% を超えるかの真偽値で、50% ちょうどは `false` です。プロンプト本文・ファイルパス・会話 ID・利用者識別子・ローカル設定ハッシュは送信されません。
- **モデル名とルートの正規化**: `model` は前後空白除去・小文字化のうえ末尾のエフォート接尾辞 `-(minimal|low|medium|high|xhigh)` を最大 1 回除去し、残るベースモデル名が `^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$`（2〜64 文字）に一致することを検証します。`route` は `^[a-z0-9][a-z0-9._-]{1,31}$`（2〜32 文字）です。形式外や未知のキーは HTTP `400` を返します。
- **地域変換と 60 分保持**: サーバーは Cloudflare の大陸コードから 4 地域（`APAC`・`NAM`・`EUR`・`OTHER`）へ変換するのみで、IP アドレスを保存しません。外部 DB（D1 / R2）は使わず Durable Object 内 SQLite の 60 分枠で保持し、60 分を超えた観測は読み出し対象から外れ上書き消去されます。
- **ローカル抽出の除外条件**: `client/filter.mjs` は `transcript.jsonl` 末尾最大 256 KiB を読み取り、（1）未記録会話の先頭応答、（2）effort を含むモデル文字列の変化、（3）ターン間の `<USER_SETTINGS_CHANGE>`、（4）総入力トークン（`input_tokens + cache_read_tokens`）の減少・0 以下、（5）4 設定ファイル（`.gemini/antigravity-cli/settings.json`・`.gemini/config/config.json`・`.gemini/config/hooks.json`・`.gemini/config/mcp_config.json`）のローカル SHA-256 変化直後の先頭ペア、（6）60 分超の過去ターン・異常未来時刻、（7）経過 `0..3600` 秒外、（8）エフォート接尾辞除去後にモデル名形式へ一致しないもの、を送信から除外します。

---

### API 一覧・セルフホスト・ローカル開発

- `GET /api/v1/health` — `200 {"ok":true,"service":"embercline"}` を返します。
- `POST /api/v1/observations` — 5 項目の観測を 1 件記録し（ボディ上限 4 KiB）、`{ accepted, normalized_model, region, snapshot }` を返します。
- `GET /api/v1/weather` — `WeatherSnapshot` を返します（`?resolution=1..10&window=5..60&model=...&region=APAC|NAM|EUR|OTHER&route=...`、20 秒キャッシュ、上限到達時は HTTP `429` または `503`＋`Retry-After`）。
- `OPTIONS /api/v1/{health,observations,weather}` — CORS ヘッダ（`Access-Control-Allow-Origin: *`）付きで `204` を返します。
- **セルフホスト**: `wrangler.jsonc` に環境固有の Account ID・Zone ID・独自ドメインルートは含めておらず、`"workers_dev": false` を設定しています。自身の Cloudflare アカウントへデプロイする場合:
  - 独自ドメイン指定: `CLOUDFLARE_ACCOUNT_ID=<account_id> pnpm exec wrangler deploy --domains <your-domain>`
  - またはフォーク先の `wrangler.jsonc` で `workers_dev` を有効化して `pnpm exec wrangler deploy` を実行します。
  - 任意環境変数: `EMBERCLINE_MIN_SERIES_SAMPLES`（サーバー側、正の整数、既定 `3`。少数環境での確認時は `1` を指定可能）、`VITE_GITHUB_REPO_URL`（Web ビルド時、既定 `https://github.com/uyuris/embercline`。空文字 `""` 指定で GitHub リンクボタンを非表示）。

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm dev:worker
```

### 公開ソースミラー・Issues・Pull Requests

このリポジトリは一方向同期の公開ソースミラーです。

- **Pull Requests**: Pull Request からの直接マージには対応していません。MIT License の範囲で自由にフォーク・改変して利用できます。
- **Issues**: 不具合報告やフィードバックの参考確認先として開放していますが、個別回答は保証していません。

### ライセンス

[MIT License](LICENSE)
