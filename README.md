# Embercline

**Public prompt-cache survival statistics and API for `agy` (Antigravity CLI) — built around a single-round-trip give-and-take client so you can contribute anonymous observations and plug live community-observed survival curves directly into your interactive session workflow, autonomous harnesses, and automation scripts.**

**`agy`（Antigravity CLI）のプロンプトキャッシュ実効寿命を匿名で持ち寄り、送信と最新集計の受け取りを 1 往復で完結するギブ・アンド・テイク型の公式クライアントを通じて、手元の対話セッション運用や自律ハーネス・自動化スクリプトのキャッシュ戦略へそのまま取り込むための公開統計基盤・API。**

Live dashboard: [https://embercline.uyuris.dev](https://embercline.uyuris.dev)

[English](#english) | [日本語](#日本語)

---

<a id="english"></a>
## English

### Why & How to Use Embercline

Prompt caching in `agy` is a provider-managed implicit cache whose effective lifetime shifts with server memory pressure and load—dropping from 40–50 minutes during quiet periods to under 20 minutes during peak traffic. Because no official real-time TTL metric exists, you normally learn about a cache eviction only after paying the full rebuild cost of hundreds of thousands of tokens.

Embercline pools minimal anonymous observations from participants into a live 60-minute survival curve per base model and coarse region. The server intentionally returns only observed statistics (`hit_rate`, `total`, `trend_delta`)—never a single "recommended keepalive interval"—to avoid synchronized keepalive bursts and let each caller decide based on its own context size and miss cost.

#### 1. Interactive Session Continuity vs. Fresh Start (Web Dashboard)

Before resuming a heavy conversation with hundreds of thousands of tokens after stepping away, open [https://embercline.uyuris.dev](https://embercline.uyuris.dev) and check your model and region (`APAC`, `NAM`, `EUR`, or `OTHER`). If the hit rate at your elapsed idle time has already dropped, summarize and rotate to a fresh session instead of appending directly and paying a full cache rebuild.

#### 2. Dynamic Control in Autonomous Harnesses & Scripts (Give-and-Take CLI Client)

Invoke the official CLI client (`node ~/.local/share/embercline/embercline-hook.mjs`) from your harness or automation script to get the latest `WeatherSnapshot` JSON (`series[].buckets[]` with `gap_min_seconds`, `gap_max_seconds`, `hit_rate`, `hits`, `total`, `trend_delta`):

- **Give-and-take by default**: If unsent anonymous observations exist in your recent `agy` transcripts, the client sends them via `POST /api/v1/observations` (bundling your query parameters on the final request) and prints the server's latest `WeatherSnapshot` in a single round trip. Only when 0 unsent observations exist does it fall back to `GET /api/v1/weather`, emitting the exact same JSON schema.
- **No double-counting with the interactive `Stop` hook**: Both the default CLI fetch and the background `Stop` hook (`--hook`) share the same per-conversation cursor file and exclusive lock (`~/.local/state/embercline/state.json.lock`).
- **Adaptive decisions**: Keep heavy-context jobs moving within elapsed-time buckets where `hit_rate` remains high and `trend_delta` is not falling sharply; once an idle session has already crossed the survival cliff, stop wasting fixed-interval keepalive pings and branch into a summarize-or-reset path based on your local token cost.

---

### Quick Start: Install, Give-and-Take Fetch & Read-Only Exception

Requires Node.js 24+ (zero external npm dependencies).

#### 1. One-liner Setup (`install.sh`)

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

From a local checkout (for example, against `pnpm dev:worker` on `http://127.0.0.1:8787`):

```sh
sh client/install.sh --url "http://127.0.0.1:8787"
```

`client/install.sh` installs `filter.mjs` and `embercline-hook.mjs` into `~/.local/share/embercline`, writes the normalized endpoint URL to `~/.config/embercline/config.json`, and idempotently merges a `hooks.embercline` (`Stop`) entry (`node "<hookScript>" --hook`) into `~/.gemini/config/hooks.json` without altering existing hooks.

#### 2. Standard Give-and-Take Unified Fetch (Recommended Default)

```sh
node ~/.local/share/embercline/embercline-hook.mjs --resolution 5 --window 60 --region APAC
```

This default mode never reads `stdin` (so it never hangs inside non-TTY harness subprocesses). It inspects recent `agy` transcripts (explicit `--transcript <path>`, or files updated within the last 60 minutes under `~/.gemini/antigravity-cli/brain/`), advances the shared cursor under `~/.local/state/embercline/state.json.lock`, sends any unsent valid observations via `POST /api/v1/observations` to receive the latest `WeatherSnapshot` in the same round trip, and falls back to `GET /api/v1/weather` only when there are 0 unsent observations. Because it shares the cursor lock with the `--hook` `Stop` hook, running both never double-counts observations.

Example `WeatherSnapshot` JSON output (`--resolution 5 --window 60 --region APAC`, showing 2 representative buckets from the 12 buckets spanning `0..3600` seconds; every bucket contains all 10 keys):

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

#### 3. Exception Path: Read-Only Fetch Without Telemetry (`--read-only` / `curl`) & Local `--dry-run`

Read-only access is intentionally kept open as an explicit exception for environments without `agy` logs or users who prefer not to send telemetry, so no one is forced to send dummy observations that would pollute the live statistics.

Fetch via `--read-only` (touches neither transcripts nor `state.json`; prints the exact same `WeatherSnapshot` JSON):

```sh
EMBERCLINE_URL="https://embercline.uyuris.dev" \
  node ~/.local/share/embercline/embercline-hook.mjs --read-only --resolution 5 --window 60 --region APAC
```

Or query `GET /api/v1/weather` directly with `curl` (Cloudflare edge cache TTL 20 seconds; no cross-origin browser CORS headers are added):

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?resolution=5&window=60&region=APAC"
```

Inspect local pair extraction and exclusion reasons (including 60-minute staleness filtering) without modifying `state.json` or sending:

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run /path/to/transcript.jsonl
```

---

### Safety, Privacy & 60-Minute Ephemeral Design

Both the lightweight client (`client/`) and the Cloudflare Workers + SQLite Durable Object server (`src/`, `web/`) are open-sourced under the MIT License so every byte sent and stored can be audited end to end:

- **Non-blocking & zero dependencies**: The `Stop` hook (`--hook`) spawns a detached `--send` child process and immediately prints `{}` and exits `0`, so `agy` is never blocked. The client uses only Node.js 24+ built-ins and reads at most the trailing 256 KiB of `transcript.jsonl` in constant size.
- **Strict 5-field anonymous payload**: `POST /api/v1/observations` accepts only `{ model, route, gap_seconds, cache_hit, read_ratio_band }` inside `observation`. Any unknown extra key, unsupported model, or field mismatch is rejected with HTTP `400`. Prompt text, file paths, conversation UUIDs, user identifiers, and local config hashes are never transmitted.
- **No IP storage & 60-minute ring buffer**: The server maps Cloudflare's coarse continent code to 4 regions (`APAC`, `NAM`, `EUR`, `OTHER`) without reading or storing IP addresses. No external persistent database (D1 / R2) is used; a single SQLite-backed Durable Object (`EmberclineWeatherDO`) holds a fixed 60-slot ring buffer (`minuteEpoch % 60`, checkpointed at most once per minute) where observations older than 60 minutes are excluded from reads and overwritten.
- **Automatic exclusion of self-inflicted misses, stale logs & majority-read hit definition**:
  - `client/filter.mjs` tracks per-conversation UUID cursors and a local SHA-256 hash of 4 settings files (`.gemini/antigravity-cli/settings.json`, `.gemini/config/config.json`, `.gemini/config/hooks.json`, `.gemini/config/mcp_config.json`) in `~/.local/state/embercline/state.json`, automatically excluding: (1) the first turn of a conversation, (2) raw `model` string changes including effort suffixes (such as `gemini-4-neon-medium` vs. `gemini-4-neon-high`), (3) `<USER_SETTINGS_CHANGE>` between turns, (4) total input token (`input_tokens + cache_read_tokens`) decrease or non-positive counts (such as compaction), (5) local 4-file settings hash changes, (6) turns older than 60 minutes (`stale_observation`) or abnormal future timestamps (`future_observation`) so first-time installs never pollute the current slot with old logs, and (7) elapsed gaps outside `0..3600` seconds or models outside the 4 allowed base models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen-tiered`, `gemini-helium`).
  - `cache_hit` is defined as strictly greater than 50% cache read (`2 * cacheReadTokens > totalInputTokens`). Exactly `50%` is classified as a miss (`cache_hit: false`, `read_ratio_band: "25_50"`). On the server, `cache_hit: true` requires `"50_75"` or `"75_100"`, and `cache_hit: false` requires `"0"`, `"1_25"`, or `"25_50"`.

---

### API Summary, Architecture & Self-Hosting

#### API Summary

- `GET /api/v1/health` — Returns `200 {"ok":true,"service":"embercline"}` without invoking the Durable Object.
- `POST /api/v1/observations` — Records one anonymous 5-field observation (stripping one trailing effort suffix and enforcing the 4-model allowlist) and returns `{ accepted, normalized_model, region, snapshot }` with `Cache-Control: no-store`. Rejects invalid or extra-key payloads with HTTP `400`.
- `GET /api/v1/weather` — Returns a `WeatherSnapshot` (`?resolution=1..10&window=5..60&model=...&region=APAC|NAM|EUR|OTHER&route=...`, default `resolution=1`, `window=60`), cached for 20 seconds at the Cloudflare edge (`Cache-Control: public, max-age=20, s-maxage=20`). Includes `earlier_*` and `recent_*` counts per bucket for exact client-side re-aggregation.

#### Architecture & Self-Hosting

- **Workers Static Assets**: `web/` builds to `dist/client/` (also bundling `install.sh` and `client/{filter.mjs,embercline-hook.mjs}`) and is served with `assets.run_worker_first: ["/api/*"]`, consuming zero Worker invocations for static files.
- **Single Global Durable Object & Circuit Breaker**: All aggregations route to `WEATHER_DO.idFromName("global")` (`EmberclineWeatherDO`, delegating pure ring-buffer math to `src/ring-aggregator.ts`) with an authoritative UTC daily (500,000) and monthly (15,000,000) request circuit breaker. When tripped, the Worker edge layer short-circuits with HTTP `503` using isolate memory and the Cache API without invoking the DO.
- **Environment-free `wrangler.jsonc`**: No Cloudflare Account ID, Zone ID, or custom domain routes are hardcoded in `wrangler.jsonc`; pass account and route settings via Wrangler flags or environment variables when self-hosting.

#### Local Development

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm dev:worker
```

#### License

[MIT License](LICENSE)

---

<a id="日本語"></a>
## 日本語

### Embercline を使う目的と 2 つの活用シナリオ

`agy`（Antigravity CLI）のプロンプトキャッシュは、開発者が保持時間（TTL）を予約できる明示キャッシュではなく、提供側のメモリ負荷と混雑度によって実効寿命が変動する暗黙キャッシュです。平時は 40〜50 分台まで持つ一方、混雑時は 20 分以下まで急に縮みます。公式のリアルタイム寿命指標は無いため、通常はリクエストを送って数十万トークン分のキャッシュ再構築コストを払った後でしか失効に気づけません。

Embercline は、参加者が匿名で持ち寄った最小限の観測からモデル別・地域別の直近 60 分生存曲線を公開します。一斉送信バーストを防ぎ、手元の保持トークン量ごとのミス損失差を活かすため、サーバーはあえて一律の「推奨キープアライブ秒数」を返さず、実測統計（`hit_rate`・`total`・`trend_delta`）だけを返します。

#### 1. 対話セッションの継続／切り替え判断（Web 画面）

席を外したあとに数十万トークンの重い会話を再開する前、公開画面（[https://embercline.uyuris.dev](https://embercline.uyuris.dev)）で自分の地域（`APAC`・`NAM`・`EUR`・`OTHER`）とモデルの生存曲線を確認します。該当する経過時間帯のヒット率がすでに落ちているなら、そのまま追記してキャッシュ再構築コストを被る前に、コンテキストを要約・整理して新規セッションへ切り替える判断に使えます。

#### 2. 自律ハーネス・ランナーからの動的制御（ギブ・アンド・テイク一体型クライアント）

公式クライアント（`node ~/.local/share/embercline/embercline-hook.mjs`）をハーネスや自動化スクリプトから呼び出し、最新の `WeatherSnapshot` JSON（`series[].buckets[]` の `gap_min_seconds`・`gap_max_seconds`・`hit_rate`・`hits`・`total`・`trend_delta` 等）を受け取って制御に組み込めます。

- **既定がギブ・アンド・テイク 1 往復**: 手元の直近 `agy` ログに未送信の匿名観測があれば `POST /api/v1/observations`（最終 1 件に指定クエリを同梱）で送信と最新 `WeatherSnapshot` 取得を 1 往復で完結させます。未送信観測が 0 件のときだけ `GET /api/v1/weather` へフォールバックし、常にまったく同一の JSON スキーマを標準出力へ返します。
- **`Stop` フックとの二重送信ゼロ**: 対話セッション向けの自動送信フック（`--hook`）と同一の会話別カーソルファイルおよび排他ロック（`~/.local/state/embercline/state.json.lock`）を共有するため、併用しても同じ観測が二重計上されません。
- **手元のコストに応じた分岐**: 重いコンテキストを抱えたジョブは `hit_rate` が高く急落（負の `trend_delta`）していない時間帯のうちに次ステップを連続実行し、すでに寿命の崖を超えたアイドル状態では無駄な固定周期 ping を止めて要約や退避経路へ切り替えます。

---

### クイックスタート：導入・標準のギブ・アンド・テイク取得・送信オフ例外導線

Node.js 24+ のみで動作します（外部 npm 依存ゼロ）。

#### 1. ワンライナー導入（`install.sh`）

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

ローカルリポジトリから導入する場合（例：`pnpm dev:worker` の `http://127.0.0.1:8787` 向け）：

```sh
sh client/install.sh --url "http://127.0.0.1:8787"
```

`client/install.sh` は `filter.mjs` と `embercline-hook.mjs` を `~/.local/share/embercline` へ配置し、正規化した接続先 URL を `~/.config/embercline/config.json` に保存したうえで、既存フックを壊さず `~/.gemini/config/hooks.json` へ `hooks.embercline`（`Stop`、`node "<hookScript>" --hook`）を冪等に登録します。

#### 2. 標準のギブ・アンド・テイク一体取得（推奨の入口）

```sh
node ~/.local/share/embercline/embercline-hook.mjs --resolution 5 --window 60 --region APAC
```

この標準モードは標準入力を一切読まないため、非 TTY のハーネス子プロセスから呼んでも待機で止まりません。手元の `agy` トランスクリプト（明示 `--transcript <path>` 指定、または `~/.gemini/antigravity-cli/brain/` 配下で直近 60 分以内に更新された会話ログ）から未送信の匿名観測を抽出し、`~/.local/state/embercline/state.json.lock` 下でカーソルを更新して、未送信があれば `POST /api/v1/observations` の 1 往復で最新 `WeatherSnapshot` を受け取り、0 件のときだけ `GET /api/v1/weather` へフォールバックします。`--hook` フックと排他カーソルを共有しているため二重送信は起きません。

`WeatherSnapshot` の返却 JSON 例（`--resolution 5 --window 60 --region APAC`、`0..3600` 秒をカバーする全 12 バケットのうち代表的な 2 件を抜粋。各バケットは同一の 10 キーを持ちます）：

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

#### 3. 例外導線：テレメトリ送信オフでの取得専用（`--read-only` / `curl`）とローカル確認（`--dry-run`）

手元に `agy` ログを持たない集計参照環境や、テレメトリ送信をオフにしたい利用者がダミー値を送って統計を汚染しないよう、送信オフの取得専用導線を明示的な例外として開放しています。

`--read-only` で取得する（トランスクリプトにも `state.json` にも一切触れず、同一スキーマの `WeatherSnapshot` JSON を返します）：

```sh
EMBERCLINE_URL="https://embercline.uyuris.dev" \
  node ~/.local/share/embercline/embercline-hook.mjs --read-only --resolution 5 --window 60 --region APAC
```

または `curl` で `GET /api/v1/weather` を直接取得します（Cloudflare エッジキャッシュ TTL 20 秒、ブラウザ別オリジン向け CORS ヘッダ非付与）：

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?resolution=5&window=60&region=APAC"
```

`state.json` を更新せず、送信もせずにローカルでペア抽出と除外理由（60 分鮮度除外を含む）を確認する：

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run /path/to/transcript.jsonl
```

---

### 安心して観測を持ち寄れる仕組み

軽量クライアント（`client/`）と Cloudflare Workers ＋ SQLite Durable Object サーバー（`src/`, `web/`）のすべてを MIT License で公開しており、送信内容から集計・消去までコード全体を確認できます。

- **応答を止めない軽量設計**: `Stop` フック（`--hook`）はデタッチ子プロセス（`--send`）を起動して即座に `{}` を返して終了するため、`agy` の応答を一切待たせません。Node.js 24+ 標準機能のみで動作し、`transcript.jsonl` の末尾最大 256 KiB のみを定数サイズで読み取ります。
- **厳密 5 項目の匿名送信**: `POST /api/v1/observations` の `observation` は `{ model, route, gap_seconds, cache_hit, read_ratio_band }` の 5 キーのみを受理します。未知の余分なキー・対象 4 ベースモデル外・項目間の整合違反は HTTP `400` で拒否され、プロンプト本文・ファイルパス・会話 UUID・利用者識別子・ローカル設定ハッシュは一切送信しません。
- **IP 非保存と 60 分固定スロット揮発**: サーバーは Cloudflare の大陸コードから 4 地域（`APAC` / `NAM` / `EUR` / `OTHER`）へ丸めるのみで、IP アドレスを参照・保存しません。永続外部 DB（D1 / R2）は使わず、単一 Durable Object（`EmberclineWeatherDO`）内の SQLite 固定 60 スロット（`minuteEpoch % 60`、チェックポイントは最大 1 分 1 回以下）で管理し、60 分を超えた観測は読み出し対象外かつ巡回上書きで揮発します。
- **自己起因ミス・過去ログの自動除外と過半キャッシュ読取の定義**:
  - `client/filter.mjs` は会話 UUID ごとのカーソルと 4 設定ファイル（`.gemini/antigravity-cli/settings.json`・`.gemini/config/config.json`・`.gemini/config/hooks.json`・`.gemini/config/mcp_config.json`）のローカル SHA-256 ハッシュを `~/.local/state/embercline/state.json` に保持し、次の条件を自動で除外します：（1）初回ターン、（2）effort サフィックスを含む生モデル文字列の不一致（例：`gemini-4-neon-medium` と `gemini-4-neon-high`）、（3）ターン間の `<USER_SETTINGS_CHANGE>`、（4）総入力トークン（`input_tokens + cache_read_tokens`）の減少または 0 以下（圧縮等）、（5）4 設定ファイルハッシュの変化、（6）現在時刻から 60 分超の古いターン（`stale_observation`）や異常未来時刻（`future_observation`）— 初回導入時に過去ログが現在スロットへ混入するのを防ぎます、（7）経過時間 `0..3600` 秒外または対象 4 ベースモデル（`gemini-4-neon`・`gemini-4-carbon`・`gemini-4-hydrogen-tiered`・`gemini-helium`）外。
  - `cache_hit` は過半キャッシュ読取（`2 * cacheReadTokens > totalInputTokens`）で判定し、`50%` ちょうどはミス側（`cache_hit: false`, `read_ratio_band: "25_50"`）に分類します。サーバー側でも `cache_hit: true` は `"50_75"` / `"75_100"`、`cache_hit: false` は `"0"` / `"1_25"` / `"25_50"` との整合を検証します。

---

### API 一覧・アーキテクチャ・セルフホスト

#### API 一覧

- `GET /api/v1/health` — Durable Object を呼ばず HTTP `200` で `{"ok":true,"service":"embercline"}` を返します。
- `POST /api/v1/observations` — 匿名 5 項目の観測を 1 件記録し（末尾の effort サフィックスを 1 回除去して 4 ベースモデルへ正規化）、同一往復で最新スナップショット（`{ accepted, normalized_model, region, snapshot }`、`Cache-Control: no-store`）を返します。不正入力や未知キー混入は HTTP `400` で拒否します。
- `GET /api/v1/weather` — 読み取り専用の `WeatherSnapshot`（`?resolution=1..10&window=5..60&model=...&region=APAC|NAM|EUR|OTHER&route=...`、既定 `resolution=1`, `window=60`）を Cloudflare エッジキャッシュ（TTL 20 秒、`Cache-Control: public, max-age=20, s-maxage=20`）で返します。各バケットに `earlier_*` / `recent_*` を含み、クライアント側での正確な再集約に対応します。

#### アーキテクチャとセルフホスト

- **Workers Static Assets**: `web/` のビルド出力 `dist/client/`（`install.sh` と `client/{filter.mjs,embercline-hook.mjs}` を同梱）を `assets.run_worker_first: ["/api/*"]` で直配信し、静的アセット配信時の Worker 実行消費を 0 に抑えます。
- **単一グローバル Durable Object と二段サーキットブレーカー**: 全集計は単一インスタンス `WEATHER_DO.idFromName("global")`（`EmberclineWeatherDO`、純粋リング集計は `src/ring-aggregator.ts` に分離）へ集約し、UTC 日次（500,000 件）・月次（15,000,000 件）の上限を管理します。上限到達時は Worker エッジ側が isolate メモリと Cache API で DO 非呼出のまま HTTP `503` を短絡返却します。
- **環境固有 ID を含まない `wrangler.jsonc`**: Cloudflare Account ID・Zone ID・独自ドメインのルート設定は `wrangler.jsonc` に埋め込んでいません。セルフホスト時は Wrangler のフラグまたは環境変数で渡してください。

#### ローカル開発

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm dev:worker
```

#### ライセンス

[MIT License](LICENSE)
