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
- **Harnesses and scripts (CLI / HTTP API)**: Send observations with `curl` or `embercline-hook.mjs --record`, and fetch `WeatherSnapshot` JSON from the bundled CLI or HTTP API for your own scheduling or session-rotation logic.

---

### Requirements & Setup (`install.sh`)

- **Supported environment**: POSIX environments (macOS, Linux, etc.) with Node.js 24+. `client/install.sh` does not support native Windows.
- **URL transport**: Endpoints require `https://` (`http://` is accepted only for loopback hosts: `127.0.0.1`, `localhost`, `[::1]`).
- You can either clone a tagged release to inspect the code before installing, or run the hosted install script directly.

**Clone a release tag and inspect first:**

```sh
git clone --branch v0.1.1 --depth 1 https://github.com/uyuris/embercline.git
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
2. `~/.config/embercline/config.json` (`EMBERCLINE_CONFIG_FILE`, mode `0600`) — server URL configuration
3. `~/.gemini/config/hooks.json` (`AGY_HOOKS_FILE`) — by default, registers `hooks.embercline` as a `Stop` hook (`node '.../embercline-hook.mjs' --hook`) that sends unsent observations in batches in the background at the end of each `agy` turn. Pass `--no-hook` to install only the CLI scripts and `config.json` without reading or modifying `hooks.json`.
4. `~/.local/state/embercline/state.json` (`EMBERCLINE_STATE_FILE`, mode `0600`) — created at runtime to store per-conversation cursors and the local settings hash.

**Uninstall:**

Run the installer with `--uninstall` (`--url` is not required; removes the 4 paths above and only the `hooks.embercline` entry in `hooks.json`, keeping other hooks intact):

```sh
sh client/install.sh --uninstall
```

Or remove manually: delete `~/.local/share/embercline`, `~/.config/embercline/config.json`, `~/.local/state/embercline`, and the `hooks.embercline` key from `~/.gemini/config/hooks.json`.

**Where setup ends by use case:**

- **Interactive `agy` users** (sending observations and reading the Web view): setup is complete after running `install.sh`; no further CLI commands are required.
- **Harness / script users**: send observations via the HTTP API or `--record`, and fetch `WeatherSnapshot` JSON below.

---

### Sending Observations from Custom Clients & Harnesses

`POST /api/v1/observations` accepts `application/json` requests directly from `curl`, scripts, or custom hooks with no account or API key. Recorded observations appear in `GET /api/v1/weather` and the Web view from the first sample (`MIN_PUBLIC_SERIES_SAMPLES = 1`).

#### 1. `curl` One-Liners (No Installation Required)

**Minimal 3 fields (`route` defaults to `"custom"`):**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"observation":{"model":"gemini-4-neon","gap_seconds":420,"cache_hit":true}}'
```

**Raw token counts (server computes `cache_hit` as `cache_read_tokens * 2 > input_tokens + cache_read_tokens`):**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"observation":{"model":"gemini-4-neon","gap_seconds":420,"input_tokens":1200,"cache_read_tokens":4800}}'
```

**Per-turn batch (1–64 items in one request, 16 KiB body limit):**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"observations":[{"model":"gemini-4-neon","route":"my-harness","gap_seconds":120,"cache_hit":true},{"model":"gemini-4-neon","route":"my-harness","gap_seconds":600,"input_tokens":800,"cache_read_tokens":3200}]}'
```

When `query` is omitted, the server skips snapshot aggregation and returns `{ "accepted": true, "accepted_count": N, "normalized_model": "...", "normalized_models": [...], "region": "..." }`. Include `"query": {}` (or query filters) at the top level to receive `snapshot` in the same response.

#### 2. Bundled CLI `--record` Mode

Send a single observation from any shell script or hook without maintaining a local cursor file:

```sh
# Synchronous POST with boolean hit/miss
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 --hit --route my-harness

# Synchronous POST with raw token counts
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 --input-tokens 1200 --cache-read-tokens 4800

# Detached background send (spawns a new session and exits 0 immediately)
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 --miss --detach
```

#### 3. Integration Notes for Custom Hooks

- **Batch per turn or detach**: Send all steps from a turn in one `{ "observations": [...] }` request, or spawn the sender in a detached session (`--detach`) so hook exit does not interrupt HTTP requests.
- **Advance cursors after HTTP `2xx`**: Persist your local log cursor only after receiving an HTTP `2xx` response so failed requests can be retried on the next run.
- **Exclude self-induced cache misses**: Skip the first turn of a conversation, turns immediately following a model or effort change, turns with settings changes, and turns where total input tokens (`input_tokens + cache_read_tokens`) decreased.

---

### Fetching Snapshot JSON

#### 1. Bundled CLI (default: batch-send unsent observations and fetch)

```sh
node ~/.local/share/embercline/embercline-hook.mjs --resolution 5 --window 60 --region APAC
```

Reads `agy` transcripts updated within the last 60 minutes (or a specific file via `--transcript <path>`). Unsent observations are sent in chunks of up to 64 items via `POST /api/v1/observations` (`{ "observations": [...] }`), with `query` attached on the final chunk so `WeatherSnapshot` JSON is printed to `stdout` in the same round trip; if 0 observations are pending, it fetches `GET /api/v1/weather` and prints the same JSON format. Cursors in `state.json` advance only after HTTP `2xx` responses, so failed deliveries remain eligible for retry on the next run. It shares `state.json` with the `Stop` hook and does not read `stdin`.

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
  "generated_at": "2026-12-22T03:00:00.000Z",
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
- **Minimum display sample count**: By default (`1` sample, configurable via `EMBERCLINE_MIN_SERIES_SAMPLES`), models or routes with fewer than the threshold observations inside `window_minutes` are omitted from `available_models`, `available_routes`, `available_regions`, `series`, `total_samples`, `overall_hit_rate`, and `overall_trend_delta`.
- `overall_hit_rate` / `overall_trend_delta` — Aggregate hit rate and half-window delta across all included observations.
- `series[].buckets[]`:
  - `gap_min_seconds` / `gap_max_seconds` — Elapsed seconds since the previous request covered by the bucket.
  - `hits` / `total` / `hit_rate` — Hit count, total count, and hit rate over the full `window_minutes`.
  - `earlier_hits` / `earlier_total` — Observations recorded in the older half of `window_minutes`.
  - `recent_hits` / `recent_total` — Observations recorded in the newer half of `window_minutes`.
  - `trend_delta` — `recent_hits / recent_total - earlier_hits / earlier_total` (`null` when either half has 0 observations).

---

### Sent Data & Retention

- **Accepted observation fields**: Each element in `observation` or `observations[]` accepts only keys from `{ model, route, gap_seconds, cache_hit, read_ratio_band, input_tokens, cache_read_tokens }` (unknown keys return HTTP `400`). `route` defaults to `"custom"`. Provide either `cache_hit` (with optional `read_ratio_band`) or raw token counts (`input_tokens` and `cache_read_tokens`, where `cache_hit` is `true` when `cache_read_tokens` exceeds 50% of `input_tokens + cache_read_tokens`; exact 50% is `false`). Prompt text, file paths, conversation IDs, user identifiers, and local settings hashes are not sent.
- **Model & route normalization**: A single trailing effort suffix matching `-(minimal|low|medium|high|xhigh)` is stripped from `model` after trimming and lowercasing; the resulting base model name must match `^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$` (2–64 characters). `route` must match `^[a-z0-9][a-z0-9._-]{1,31}$` (2–32 characters). Invalid formats or unknown keys return HTTP `400`.
- **Region & 60-minute retention**: The server maps Cloudflare's continent code to 4 regions (`APAC`, `NAM`, `EUR`, `OTHER`) and does not store IP addresses. No external database (D1 / R2) is used; data is held in a 60-minute SQLite ring in a Durable Object, where entries older than 60 minutes are excluded from reads and overwritten.
- **Local exclusion rules**: `client/filter.mjs` reads at most the trailing 256 KiB of regular `transcript.jsonl` files and excludes: (1) the first response of an unrecorded conversation, (2) raw model string change including effort suffix, (3) `<USER_SETTINGS_CHANGE>` between turns, (4) decreased or non-positive total input tokens (`input_tokens + cache_read_tokens`), (5) the first pair after a change in the local SHA-256 hash of 4 settings files (`.gemini/antigravity-cli/settings.json`, `.gemini/config/config.json`, `.gemini/config/hooks.json`, `.gemini/config/mcp_config.json`), (6) turns older than 60 minutes or abnormal future timestamps, (7) elapsed gaps outside `0..3600` seconds, and (8) model names that do not match the base model format after stripping one effort suffix.

---

### API, Self-Hosting & Local Development

- `GET /api/v1/health` — Returns `200 {"ok":true,"service":"embercline"}`.
- `POST /api/v1/observations` — Requires `Content-Type: application/json` (16 KiB body limit; returns `415` for non-JSON `Content-Type` and `403` for cross-origin browser headers). Accepts `{ observation, query? }` or `{ observations: [1..64], query? }` and returns `{ accepted, accepted_count, normalized_model, normalized_models, region }` (plus `snapshot` when `query` is provided).
- `GET /api/v1/weather` — Returns `WeatherSnapshot` (`?resolution=1..10&window=5..60&model=...&region=APAC|NAM|EUR|OTHER&route=...`, 20-second cache; returns HTTP `429` with `Retry-After` when per-client rate limits are reached).
- `OPTIONS /api/v1/{health,observations,weather}` — Returns `204` with read CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`).
- **Self-hosting**: `wrangler.jsonc` contains no hardcoded Account ID, Zone ID, or custom domain routes, and sets `"workers_dev": false`. To deploy to your own Cloudflare account:
  - Custom domain: `CLOUDFLARE_ACCOUNT_ID=<account_id> pnpm exec wrangler deploy --domains <your-domain>`
  - Or enable `workers_dev` in your fork's `wrangler.jsonc` and run `pnpm exec wrangler deploy`.
  - Optional environment variables: `EMBERCLINE_MIN_SERIES_SAMPLES` (server, positive integer, default `1`), `VITE_GITHUB_REPO_URL` (Web build time, `https:` / `http:` URL, default `https://github.com/uyuris/embercline`; set to `""` to hide the GitHub link button).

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
- **ハーネス・スクリプト（CLI / HTTP API）**: `curl` や `embercline-hook.mjs --record` で観測を送信し、同梱 CLI または HTTP API から `WeatherSnapshot` JSON を取得して待機やセッション切り替えの制御に組み込めます。

---

### 対応環境と導入手順（`install.sh`）

- **対応環境**: macOS / Linux 等の POSIX 環境＋Node.js 24+。`client/install.sh` は Windows ネイティブ環境には対応していません。
- **接続先プロトコル**: 接続先 URL は `https://` を指定します（`http://` はループバックの `127.0.0.1`・`localhost`・`[::1]` のみ使用できます）。
- リリースタグを手元に取得してコードを確認してから導入する方法と、配信スクリプトを直接実行する方法のどちらでも導入できます。

**リリースタグを取得・確認してから導入:**

```sh
git clone --branch v0.1.1 --depth 1 https://github.com/uyuris/embercline.git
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
2. `~/.config/embercline/config.json`（`EMBERCLINE_CONFIG_FILE`、権限 `0600`）— 接続先 URL 設定
3. `~/.gemini/config/hooks.json`（`AGY_HOOKS_FILE`）— 既定では `agy` の毎ターン終了時にバックグラウンドで未送信観測をバッチ送信する `hooks.embercline` `Stop` フック（`node '.../embercline-hook.mjs' --hook`）を登録します。`--no-hook` を付けて実行した場合は `hooks.json` を読み書きせず、CLI スクリプトと `config.json` のみを配置します。
4. `~/.local/state/embercline/state.json`（`EMBERCLINE_STATE_FILE`、権限 `0600`）— 実行時に作成され、会話別カーソルとローカル設定ハッシュを保存します。

**アンインストール:**

`--uninstall` を指定して実行すると（`--url` 不要）、上記 4 パスおよび `~/.gemini/config/hooks.json` 内の `hooks.embercline` キーのみを削除します（他のフック設定は保持されます）。

```sh
sh client/install.sh --uninstall
```

手動で削除する場合は、`~/.local/share/embercline`・`~/.config/embercline/config.json`・`~/.local/state/embercline` および `~/.gemini/config/hooks.json` 内の `hooks.embercline` キーを削除してください。

**用途別の完了地点:**

- **対話利用のみ**（観測送信と Web 画面閲覧）: `install.sh` の実行で完了です。追加の CLI 実行は不要です。
- **ハーネス・スクリプト連携**: 下の HTTP API または `--record` から観測を送信し、`WeatherSnapshot` JSON を取得します。

---

### 自作クライアント・ハーネスからの観測送信（クイックスタート）

`POST /api/v1/observations` はアカウント登録や API キーなしで `curl`・スクリプト・独自フックから `application/json` を送信できます。既定の最小表示サンプル数は `1` 件のため、初回 1 件の送信後から `GET /api/v1/weather` および Web 画面へ反映されます。

#### 1. インストール不要の `curl` ワンライナー

**最短 3 項目（`route` 省略時は `"custom"`）:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"observation":{"model":"gemini-4-neon","gap_seconds":420,"cache_hit":true}}'
```

**生トークン数形式（サーバー側で `cache_read_tokens * 2 > input_tokens + cache_read_tokens` を判定）:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"observation":{"model":"gemini-4-neon","gap_seconds":420,"input_tokens":1200,"cache_read_tokens":4800}}'
```

**1 ターン一括バッチ送信（1 リクエスト 1〜64 件、ボディ上限 16 KiB）:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"observations":[{"model":"gemini-4-neon","route":"my-harness","gap_seconds":120,"cache_hit":true},{"model":"gemini-4-neon","route":"my-harness","gap_seconds":600,"input_tokens":800,"cache_read_tokens":3200}]}'
```

`query` を省略するとスナップショット集計を省いて `{ "accepted": true, "accepted_count": N, "normalized_model": "...", "normalized_models": [...], "region": "..." }` を返します。トップレベルに `"query": {}`（またはフィルタ条件）を添えると同一応答に `snapshot` を含めて返します。

#### 2. 同梱 CLI の `--record` モード

ローカルの状態ファイルを持たないシェルスクリプトや他ツールのフックから 1 コマンドで送信できます。

```sh
# 真偽値での同期送信
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 --hit --route my-harness

# 生トークン数での同期送信
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 --input-tokens 1200 --cache-read-tokens 4800

# 独立セッションでのデタッチ送信（親プロセスは即座に exit 0 で終了）
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 --miss --detach
```

#### 3. 独自フック実装時のポイント

- **ターン単位のバッチ送信またはデタッチ起動**: 1 ターン分の複数ステップを `{ "observations": [...] }` へまとめて 1 リクエストで送るか、`--detach` で独立セッションへ切り離して起動すると、フック終了時の通信中断を避けられます。
- **HTTP `2xx` 受理後のカーソル更新**: ローカルの読み取り位置は HTTP `2xx` を受け取ったあとにのみ更新すると、通信失敗分を次回実行時に再送できます。
- **自己起因ミスの除外**: 会話の初回応答、モデル・effort 変更直後、設定変更直後、および総入力トークン数（`input_tokens + cache_read_tokens`）が減少したターンは送信対象から除外してください。

---

### 集計 JSON の取得

#### 1. 同梱 CLI の既定実行（未送信観測のバッチ送信つき取得）

```sh
node ~/.local/share/embercline/embercline-hook.mjs --resolution 5 --window 60 --region APAC
```

直近 60 分以内に更新された `agy` トランスクリプト（または `--transcript <path>` 指定ファイル）を読み、未送信の有効観測があれば最大 64 件単位のバッチで `POST /api/v1/observations`（`{ "observations": [...] }`）へ送信します。最終チャンクのみ `query` を添えて最新 `WeatherSnapshot` JSON を標準出力へ返し、未送信が 0 件のときは `GET /api/v1/weather` で同一形式の JSON を返します。`state.json` のカーソルは HTTP `2xx` で受理されたチャンク末尾までのみ進むため、送信失敗分は次回実行時に再送対象として残ります。`Stop` フックと同じ `state.json` を参照し、標準入力は読みません。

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
  "generated_at": "2026-12-22T03:00:00.000Z",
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
- **最小表示サンプル数**: 既定 `1` 件（環境変数 `EMBERCLINE_MIN_SERIES_SAMPLES` で変更可能）未満のモデル・ルートは、`window_minutes` 内の集計結果（`available_models`・`available_routes`・`available_regions`・`series`・`total_samples`・`overall_hit_rate`・`overall_trend_delta`）に含まれません。
- `overall_hit_rate` / `overall_trend_delta` — 集計対象の全観測に対するヒット率と前後半期の差分。
- `series[].buckets[]`:
  - `gap_min_seconds` / `gap_max_seconds` — 前回リクエストからの経過秒区間。
  - `hits` / `total` / `hit_rate` — 時間幅全体のヒット数・総数・ヒット率。
  - `earlier_hits` / `earlier_total` — `window_minutes` の前半半期（古い側の半期）に記録された観測数。
  - `recent_hits` / `recent_total` — 後半半期（直近側の半期）に記録された観測数。
  - `trend_delta` — `recent_hits / recent_total - earlier_hits / earlier_total` のヒット率差分（いずれかの半期が 0 件のときは `null`）。

---

### 送信データと保存期間

- **受理する観測項目**: `observation` または `observations[]` の各要素は `{ model, route, gap_seconds, cache_hit, read_ratio_band, input_tokens, cache_read_tokens }` のキーのみを受け付け、未知のキーは HTTP `400` を返します。`route` 省略時は `"custom"` を適用します。ヒット判定は `cache_hit`（`read_ratio_band` は任意）または生トークン数（`input_tokens`・`cache_read_tokens`。キャッシュ読取トークンが合計の 50% を超える場合に `true`、50% ちょうどは `false`）のいずれかで指定します。プロンプト本文・ファイルパス・会話 ID・利用者識別子・ローカル設定ハッシュは送信されません。
- **モデル名とルートの正規化**: `model` は前後空白除去・小文字化のうえ末尾のエフォート接尾辞 `-(minimal|low|medium|high|xhigh)` を最大 1 回除去し、残るベースモデル名が `^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$`（2〜64 文字）に一致することを検証します。`route` は `^[a-z0-9][a-z0-9._-]{1,31}$`（2〜32 文字）です。形式外や未知のキーは HTTP `400` を返します。
- **地域変換と 60 分保持**: サーバーは Cloudflare の大陸コードから 4 地域（`APAC`・`NAM`・`EUR`・`OTHER`）へ変換するのみで、IP アドレスを保存しません。外部 DB（D1 / R2）は使わず Durable Object 内 SQLite の 60 分枠で保持し、60 分を超えた観測は読み出し対象から外れ上書き消去されます。
- **ローカル抽出の除外条件**: `client/filter.mjs` は通常ファイルの `transcript.jsonl` 末尾最大 256 KiB を読み取り、（1）未記録会話の先頭応答、（2）effort を含むモデル文字列の変化、（3）ターン間の `<USER_SETTINGS_CHANGE>`、（4）総入力トークン（`input_tokens + cache_read_tokens`）の減少・0 以下、（5）4 設定ファイル（`.gemini/antigravity-cli/settings.json`・`.gemini/config/config.json`・`.gemini/config/hooks.json`・`.gemini/config/mcp_config.json`）のローカル SHA-256 変化直後の先頭ペア、（6）60 分超の過去ターン・異常未来時刻、（7）経過 `0..3600` 秒外、（8）エフォート接尾辞除去後にモデル名形式へ一致しないもの、を送信から除外します。

---

### API 一覧・セルフホスト・ローカル開発

- `GET /api/v1/health` — `200 {"ok":true,"service":"embercline"}` を返します。
- `POST /api/v1/observations` — `Content-Type: application/json` を必須とし（ボディ上限 16 KiB、非 JSON は `415`、クロスオリジンブラウザヘッダ付きは `403`）、`{ observation, query? }` または `{ observations: [1..64], query? }` を記録して `{ accepted, accepted_count, normalized_model, normalized_models, region }`（`query` 指定時は `snapshot` を同梱）を返します。
- `GET /api/v1/weather` — `WeatherSnapshot` を返します（`?resolution=1..10&window=5..60&model=...&region=APAC|NAM|EUR|OTHER&route=...`、20 秒キャッシュ、クライアント単位の上限到達時は HTTP `429`＋`Retry-After`）。
- `OPTIONS /api/v1/{health,observations,weather}` — 読み取り用 CORS ヘッダ（`Access-Control-Allow-Origin: *`・`Access-Control-Allow-Methods: GET, HEAD, OPTIONS`）付きで `204` を返します。
- **セルフホスト**: `wrangler.jsonc` に環境固有の Account ID・Zone ID・独自ドメインルートは含めておらず、`"workers_dev": false` を設定しています。自身の Cloudflare アカウントへデプロイする場合:
  - 独自ドメイン指定: `CLOUDFLARE_ACCOUNT_ID=<account_id> pnpm exec wrangler deploy --domains <your-domain>`
  - またはフォーク先の `wrangler.jsonc` で `workers_dev` を有効化して `pnpm exec wrangler deploy` を実行します。
  - 任意環境変数: `EMBERCLINE_MIN_SERIES_SAMPLES`（サーバー側、正の整数、既定 `1`）、`VITE_GITHUB_REPO_URL`（Web ビルド時、`https:` / `http:` URL、既定 `https://github.com/uyuris/embercline`。空文字 `""` 指定で GitHub リンクボタンを非表示）。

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
