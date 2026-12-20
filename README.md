# Embercline

**Live prompt-cache survival observatory for `agy` (Antigravity CLI).**

**`agy`（Antigravity CLI）のプロンプトキャッシュ生存率分布を直近 60 分の匿名観測から映し出す公開キャッシュ気象台。**

[English](#why-embercline) | [日本語](#embercline-の意義と背景)

---

## Why Embercline?

### 1. Implicit Cache With Variable Lifetime

Prompt caching in Antigravity CLI is not an explicit cache where developers can reserve a fixed TTL. It is a provider-managed, best-effort implicit cache whose effective lifetime shifts with server memory pressure and LRU eviction—ranging from 40–50 minutes during quiet periods down to 20–30 minutes or less under heavy load.

### 2. Post-Hoc Visibility Asymmetry

There is no official live metric showing how long prompt caches are currently surviving across the provider. You only learn whether a cache survived after sending a request and inspecting the cached-token count in the response—by which point a miss has already incurred the full rebuild cost of hundreds of thousands of tokens in rate-limit budget, fees, and wait time.

### 3. Sparse Middle-Band Samples & Fixed-Keepalive Pitfalls

A single user's logs cluster around either short multi-minute replies or fixed timer intervals (such as 50 minutes), leaving a blind spot across the 20–45 minute band where the real drop-off occurs. Conversely, firing short-interval keepalives wastes wake-up cost, and synchronizing everyone on one fixed interval amplifies load spikes on the provider.

### 4. Anonymous Aggregation & Autonomous Strategy

By pooling minimal anonymous observations (elapsed time, model, coarse region, and hit outcome—never prompts or identifiers), Embercline reveals the live 60-minute survival curve across regions without extra dummy traffic. The server deliberately returns only hit rates, sample counts, and trend deltas—never a single recommended interval—so each client can choose its own hold or reset strategy from its local token size and miss cost, minimizing both synchronized bursts and expensive misses.

---

## Embercline の意義と背景

### 1. 暗黙キャッシュの変動寿命

Antigravity CLI のプロンプトキャッシュは、開発者が保持時間（TTL）を指定・予約できる明示キャッシュではなく、提供側の最善努力による暗黙キャッシュです。そのため、提供側のメモリ逼迫や追い出しの状況によって実効の生存時間が時間帯ごとに大きく変動し、平時の 40〜50 分帯から混雑時の 20〜30 分、あるいはさらに短い時間まで揺れます。

### 2. 事後にしか生死が分からない非対称性

いま提供側全体でキャッシュが何分生き残っているかを示す公式のリアルタイム指標は公開されていません。実際にリクエストを送って応答のキャッシュ読取トークン数を確認した「事後」にしか生死が分からず、外した時点ですでに数十万トークン分の再構築コスト（利用枠・料金・待ち時間の損失）が発生してしまいます。

### 3. 単一利用者ログの中間帯標本不足と固定 keepalive の弊害

ひとりの利用者の記録だけでは、普段の数分間隔のやり取りか固定タイマー待機（50 分間隔など）に観測が偏り、20〜45 分帯のどこに寿命の境目があるかの標本が足りません。一方で、全員が短い周期でむやみに keepalive を送れば呼び出しコストがかさみ、特定の固定秒数に一斉に集まれば提供側の負荷をさらに悪化させます。

### 4. 匿名集約による「実効寿命の崖」の可視化と戦略の自律分散

プロンプト本文や個人識別子を一切含まない最小限の匿名実績（経過時間・モデル・粗い観測地域・ヒット結果）を複数利用者で持ち寄ることで、余計なダミー通信を増やさずに直近 1 時間の実効生存曲線と急落の境目（実効寿命の崖）を地域別に浮かび上がらせます。サーバーはあえて一律の推奨秒数を返さず低下傾向と標本数だけを返すため、各クライアントが手元の保持トークン量とミス損失の重さに応じて自律的に維持・リセット戦略を選べ、集団全体の同時集中と無駄な keepalive・重いキャッシュミスの双方を抑えられます。

---

## Privacy & Ephemeral Guarantees / プライバシーと 60 分揮発の保証

Both the lightweight client (`client/`) and the Cloudflare Workers + SQLite Durable Object server (`src/`, `web/`) are open-sourced under the MIT License (`https://github.com/uyuris/embercline`) so anyone can audit the exact data path end to end:

- **Minimal anonymous payload only**: The client sends only 5 fields: `{ model, route, gap_seconds, cache_hit, read_ratio_band }`. Unknown extra keys are rejected with HTTP 400. Prompt text, file paths, conversation IDs, user identifiers, and local config hashes are never transmitted.
- **No IP storage**: The server maps Cloudflare's coarse continent code to `APAC` / `NAM` / `EUR` / `OTHER` and never stores or logs IP addresses. The web UI displays all 4 fixed region rows (`APAC` / `NAM` / `EUR` / `OTHER`) side by side per model.
- **Strict 60-minute ephemeral storage**: No D1, R2, or external database is used. A single global SQLite-backed Durable Object (`EmberclineWeatherDO`) maintains a fixed 60-slot ring buffer (1 slot per minute, checkpointed at most once per minute). Observations older than 60 minutes are excluded from reads and physically overwritten.
- **Self-inflicted miss filtering, majority cache-read definition, and allowed base models**:
  - Client side (`client/filter.mjs`) scans only the trailing 256 KiB of `transcript.jsonl` in `O(1)`, tracks per-conversation UUID cursors and hashes of 4 local settings files (`.gemini/antigravity-cli/settings.json`, `.gemini/config/config.json`, `.gemini/config/hooks.json`, `.gemini/config/mcp_config.json`) in `~/.local/state/embercline/state.json`, defines `cache_hit` as strictly greater than 50% cache read (`2 * cacheReadTokens > totalInputTokens`) consistent with `read_ratio_band` (`<= 50%` maps to `"0"` / `"1_25"` / `"25_50"`, `> 50%` maps to `"50_75"` / `"75_100"`), and excludes: (1) first turn of a conversation, (2) raw `model` string mismatch including `effort` suffix (`gemini-4-neon-medium` vs `gemini-4-neon-high`), (3) `<USER_SETTINGS_CHANGE>` between turns, (4) total input token decrease (compaction), (5) per-conversation local settings hash change, and (6) models outside the allowed base-model set.
  - Server side (`src/normalize.ts`) strips one trailing effort suffix (`-minimal` / `-low` / `-medium` / `-high` / `-xhigh`), enforces the closed set of 4 base models (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen-tiered`, `gemini-helium`), validates consistency between `cache_hit` and `read_ratio_band` (rejecting mismatched payloads with HTTP 400), and aggregates by **base model × coarse region × route**.

---

## Quick Start (Lightweight `agy` Client)

> **Public Endpoint Status / 公開サーバー開通状況**
>
> The official public Embercline observatory endpoint is currently being prepared for launch. Once it is live, the ready-to-run one-liner with the live URL will be published here. Until then, replace `<YOUR_EMBERCLINE_ORIGIN>` with your own deployment origin or `http://127.0.0.1:8787` when testing against a local `pnpm dev:worker` instance.
>
> 公式の公開観測サーバーエンドポイントは現在開通準備中です。開通しだい、実 URL 入りの導入ワンライナーをここへ掲載します。それまでのあいだは、`<YOUR_EMBERCLINE_ORIGIN>` をご自身の配備先オリジン、または手元で `pnpm dev:worker` を起動した確認用 URL（`http://127.0.0.1:8787`）へ置き換えてお使いください。

Requires Node.js 24+ (zero external npm dependencies).

### Install `Stop` hook (one-liner)

```sh
curl -fsSL "<YOUR_EMBERCLINE_ORIGIN>/install.sh" | sh -s -- --url "<YOUR_EMBERCLINE_ORIGIN>"
```

From a local checkout (for example, against `pnpm dev:worker` on `http://127.0.0.1:8787`), run:

```sh
sh client/install.sh --url "http://127.0.0.1:8787"
```

`client/install.sh` installs `client/filter.mjs` and `client/embercline-hook.mjs` into `~/.local/share/embercline` (fetched from the same origin `<origin>/client/` during piped execution, or copied from the local checkout), saves the endpoint URL to `~/.config/embercline/config.json`, and merges an idempotent `hooks.embercline` (`Stop`) entry into `~/.gemini/config/hooks.json` without modifying existing hooks. At runtime, the hook spawns a detached background sender and exits immediately so `agy` is never blocked; the sender scans the trailing 256 KiB of `transcript.jsonl`, advances per-conversation cursors and 4-file settings hashes in `~/.local/state/embercline/state.json`, and posts every newly eligible pair.

### Inspect locally without sending (`--dry-run`)

```sh
node client/embercline-hook.mjs --dry-run /path/to/transcript.jsonl
```

### Read-only weather snapshot (`--read-only`)

```sh
EMBERCLINE_URL="<YOUR_EMBERCLINE_ORIGIN>" \
  node client/embercline-hook.mjs --read-only --resolution 5 --window 60
```

When testing locally with `pnpm dev:worker`, set `EMBERCLINE_URL="http://127.0.0.1:8787"`.

---

## API Summary

- `GET /api/v1/health` — Returns `200 {"ok":true,"service":"embercline"}` without invoking the Durable Object.
- `POST /api/v1/observations` — Records one anonymous 5-field observation and returns the latest weather snapshot in a single round trip (`{ accepted, normalized_model, region, snapshot }`). Rejects unknown keys or non-allowlisted models with HTTP 400. Never returns recommended keepalive seconds.
- `GET /api/v1/weather` — Read-only weather snapshot (`?resolution=1..10&window=5..60&model=...&region=APAC|NAM|EUR|OTHER&route=...`, default `resolution=1`), cached at the Cloudflare edge (`max-age=20`). Returns per-`(model, region, route)` `buckets` with `earlier_*` / `recent_*` counts for client-side instant aggregation. Never returns recommended keepalive seconds.

---

## Architecture & Self-Hosting

- **Static Assets**: `web/` builds to `dist/client/` and is served directly by Cloudflare Workers Static Assets (`assets.run_worker_first: ["/api/*"]`) with zero Worker invocations for HTML/CSS/JS.
- **Single Global Durable Object**: All aggregations route to `WEATHER_DO.idFromName("global")` (`EmberclineWeatherDO`) with a 60-slot ring buffer and authoritative daily (500,000) / monthly (15,000,000) request circuit breaker. When tripped, the Worker edge layer short-circuits with HTTP `503` using isolate memory and the Cache API without invoking the DO.
- **Environment-free `wrangler.jsonc`**: `wrangler.jsonc` contains no hardcoded Account ID, Zone ID, or custom domain routes. Inject deployment-specific account/route settings via Wrangler CLI flags or environment variables when deploying.

### Local Development

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm build
pnpm dev:worker
```

---

## License

[MIT License](LICENSE)
