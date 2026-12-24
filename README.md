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

- **Supported environment**: POSIX environments (macOS, Linux, etc.) with Node.js 22+. `client/install.sh` does not support native Windows.
- **URL transport**: Endpoints require `https://` (`http://` is accepted only for loopback hosts: `127.0.0.1`, `localhost`, `[::1]`).
- You can either clone a tagged release to inspect the code before installing, or run the hosted install script directly.

**Clone a release tag and inspect first:**

```sh
git clone --branch v0.1.5 --depth 1 https://github.com/uyuris/embercline.git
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

**View the data before enabling automatic sending:**

1. Install without registering the `Stop` hook:

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev" --no-hook
```

2. Run a few turns in `agy`, then print the request bodies that would be sent. This makes no network requests and does not write files:

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run
```

   Responses from before the installation and the first response of a conversation are not sent, so they do not appear in `batches`.

3. Run the installed copy without `--no-hook` to register the `Stop` hook. When a turn ends, the hook sends the unsent observations of all conversations from the last 60 minutes:

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev"
```

**Files placed on your machine (6 paths):**

1. `~/.local/share/embercline/{filter.mjs,embercline-hook.mjs,install.sh}` (`EMBERCLINE_INSTALL_DIR`) — CLI scripts and a copy of the installer used to uninstall
2. `~/.config/embercline/config.json` (`EMBERCLINE_CONFIG_FILE`, mode `0600`) — server URL configuration
3. `~/.gemini/config/hooks.json` (`AGY_HOOKS_FILE`) — by default, registers `hooks.embercline` as a `Stop` hook (`node '.../embercline-hook.mjs' --hook`) that sends unsent observations in batches in the background at the end of each `agy` turn. With `--no-hook`, the installer places the CLI scripts, `config.json`, and `state.json`, and leaves `hooks.embercline` unregistered: if it is already in `hooks.json`, only that entry is removed.
4. `~/.local/state/embercline/state.json` (`EMBERCLINE_STATE_FILE`, mode `0600`) — stores the installation time, per-conversation cursors, the local settings hash, and the result of the last send. Responses from before the installation time are not sent.
5. `~/.local/state/embercline/record-status.json` (same directory as `state.json`, mode `0600`) — the result of the last `--record` send, written when you use `--record`. It does not contain the model name, elapsed time, token counts, or hit result.
6. `~/.local/state/embercline/record-conversations.json` (same directory as `state.json`, mode `0600`) — the previous turn of each conversation, written when you use `--record --conversation`. It contains the SHA-256 of the conversation name, the time, the model name, and the total input token count. Entries older than 60 minutes are removed on the next write.

To use other locations, set the environment variables shown in parentheses to absolute paths. If a value does not start with `/`, the installer stops without changing any files.

When installation finishes, the installer prints the destination URL, the fields that are sent and not sent, and the commands for uninstalling and checking delivery with the actual paths filled in.

**Pause and resume automatic sending:**

Run the installed copy with `--no-hook`. It removes only the `hooks.embercline` entry from `hooks.json` and keeps the CLI scripts, `config.json`, and `state.json`:

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev" --no-hook
```

To resume, run it without `--no-hook`:

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev"
```

`stop_hook_registered` in the `--status` output shows whether the hook is registered. While paused, running the CLI without a mode flag still sends unsent observations. Pausing and resuming change `hooks.json`, so responses that are unsent at that point are excluded (see (5) in Local exclusion rules).

**Uninstall:**

Run the installed copy with `--uninstall`. It makes no network requests, and removes the installed scripts, `config.json`, `state.json`, `record-status.json`, `record-conversations.json`, and only the `hooks.embercline` entry in `hooks.json`, keeping other hooks intact:

```sh
sh ~/.local/share/embercline/install.sh --uninstall
```

Or remove manually: delete `~/.local/share/embercline`, `~/.config/embercline/config.json`, `~/.local/state/embercline`, and the `hooks.embercline` key from `~/.gemini/config/hooks.json`.

**Update an existing installation:**

Run the install command again:

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

If you installed from a clone, run `sh client/install.sh --url "https://embercline.uyuris.dev"` in the updated clone instead. A valid `state.json` is kept as is, so observations that were already sent are not sent again. A `state.json` whose contents are invalid or in a different format is recreated with the current time as the installation time, and the installer prints a line saying so.

When the installed CLI and the server have different versions, running the CLI without a mode flag, with `--read-only`, or with `--record` prints one line to `stderr` with both versions and the update command. The command uses the server URL saved in `config.json`, and includes `--no-hook` if automatic sending is paused. The `Stop` hook, `--send`, and `--record --detach` do not print this line. The CLI compares the versions locally and does not send its own version to the server.

**Check delivery (`--status`):**

After an `agy` turn ends, print the local delivery status. This makes no network requests and does not write files:

```sh
node ~/.local/share/embercline/embercline-hook.mjs --status
```

```json
{
  "client_version": "0.1.5",
  "endpoint_url": "https://embercline.uyuris.dev",
  "stop_hook_registered": true,
  "last_send": {
    "attempted_epoch": 1797908400,
    "ok_epoch": 1797908400,
    "result": "ok",
    "http_status": 200,
    "sent_count": 3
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

- `client_version` — The version of the installed CLI, the same value that `--version` prints.
- `last_send` — The last send attempt (`null` if none). `result` is `ok`, `http_error`, or `network_error`; `ok_epoch` is the time of the last successful send and is kept after a later failure; `sent_count` is the number of observations accepted in that run.
- `last_record` — The last `--record` send, including `--detach` (`null` if none), with the same 5 fields as `last_send`. `result` is `skipped` when `--record --conversation` did not send the turn. `--test-send` is not included.
- `recent` — Counts over transcripts updated within the last 60 minutes. `sent_steps` is the number of steps up to the saved cursor that were not excluded, `pending_observations` is the number not yet sent, and `excluded_steps` counts excluded steps by reason. The first response of a conversation has no previous request to measure from, so it is counted as `first_turn` and not sent.

**Where setup ends by use case:**

- **Interactive `agy` users** (sending observations and reading the Web view): setup is complete after running `install.sh`; no further CLI commands are required.
- **Harness / script users**: send observations via the HTTP API or `--record`, and fetch `WeatherSnapshot` JSON below.

---

### Sending Observations from Custom Clients & Harnesses

`POST /api/v1/observations` accepts `application/json` requests directly from `curl`, scripts, or custom hooks with no account or API key. Recorded observations appear in `GET /api/v1/weather` and the Web view from the first sample (`MIN_PUBLIC_SERIES_SAMPLES = 1`).

With `"dry_run": true` (or `--test-send` in the bundled CLI), the server validates and normalizes the values and returns how it interpreted them without recording an observation. The examples below use this form.

#### 1. `curl` One-Liners (No Installation Required)

**Minimal 3 fields (`route` defaults to `"custom"`):**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observation":{"model":"gemini-4-neon","gap_seconds":420,"cache_hit":true}}'
```

**Raw token counts (server computes `cache_hit` as `cache_read_tokens * 2 > previous_total_input_tokens`):**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observation":{"model":"gemini-4-neon","gap_seconds":420,"previous_total_input_tokens":6000,"total_input_tokens":6500,"cache_read_tokens":4800}}'
```

`total_input_tokens` is the total input token count of the response, and `previous_total_input_tokens` is that of the previous response in the same conversation. The hit result shows whether more than half of the previous context was read from the cache, regardless of how much new input the turn added. Both totals include tokens read from the cache: for a response in an `agy` transcript, the total is `input_tokens + cache_read_tokens`.

`previous_total_input_tokens` must be at least `4101`. `agy` (Gemini 4) recomputes about 2,048 tokens at the end of the input on every turn even when the cache is active. When the previous total is 4,100 tokens or less, the cache-read count therefore does not exceed half of it, and the hit result cannot show whether the cache was still active.

**Per-turn batch (1–64 items in one request, 16 KiB body limit):**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observations":[{"model":"gemini-4-neon","route":"my-harness","gap_seconds":120,"cache_hit":true},{"model":"gemini-4-neon","route":"my-harness","gap_seconds":600,"previous_total_input_tokens":5000,"total_input_tokens":9000,"cache_read_tokens":4000}]}'
```

**Response to the first example:**

```json
{
  "accepted": true,
  "recorded": false,
  "accepted_count": 1,
  "normalized_model": "gemini-4-neon",
  "normalized_models": ["gemini-4-neon"],
  "region": "APAC",
  "interpreted": [
    {
      "model": "gemini-4-neon",
      "route": "custom",
      "region": "APAC",
      "gap_seconds": 420,
      "gap_bucket_seconds": [420, 480],
      "cache_hit": true,
      "read_ratio_band": "75_100"
    }
  ]
}
```

- `recorded` — `false` when `dry_run` is `true`; `true` when the observations were recorded.
- `interpreted[]` — One entry per observation, in request order: the normalized `model` and `route`, the `region` determined from the connection, `gap_seconds` with the 1-minute aggregation bucket it falls into (`gap_bucket_seconds`), the hit result (`cache_hit`), and the cache-read ratio band (`read_ratio_band`).

**To start recording**, send your measured values without `"dry_run": true`. The response has the same fields with `"recorded": true`.

Include `"query": {}` (or query filters) at the top level to receive the current `snapshot` in the same response. `query` accepts the same 6 fields as `GET /api/v1/weather`: `resolution_minutes`, `window_minutes`, `model`, `region`, `route`, and `gap_seconds`. With `dry_run`, the snapshot does not include the values you sent.

**HTTP `400` response**

If any item is invalid, no item in the request is recorded, and `errors` lists every invalid item:

```json
{
  "error": "invalid_request",
  "message": "Invalid observations: 2 of 3. First: index 1, gap_seconds: must be an integer between 0 and 3600",
  "errors": [
    {
      "index": 1,
      "field": "gap_seconds",
      "reason": "must be an integer between 0 and 3600"
    },
    {
      "index": 2,
      "field": "cache_read_tokens",
      "reason": "must not exceed total_input_tokens"
    }
  ]
}
```

- `errors[].index` — Position in `observations`, starting at `0` (`0` for a single `observation`).
- `errors[].field` — The invalid field. `"unknown"` means that the item has a key that is not accepted, and `"observation"` means that the item is not an object.
- `errors[].reason` — The condition that the field must meet. An item with several invalid fields has one entry per field.
- `errors` is an empty array when the request is rejected before its items are checked, such as for invalid JSON, more than 64 items, or an invalid `query`. `message` describes the reason.
- The response does not include submitted values or the names of unknown keys.

#### 2. Bundled CLI `--record` Mode

Send one observation per command from a shell script or your own harness that runs `agy`. Either pass the elapsed time and the hit result or token counts yourself, or pass a conversation name with `--conversation` and let the CLI keep the previous turn and calculate the elapsed time and the previous total input. `--test-send` prints the interpreted values without recording them; remove it to record.

```sh
# Check the interpretation of a boolean hit/miss (not recorded)
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 --hit --route my-harness --test-send

# Check the interpretation of raw token counts (not recorded)
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 \
  --previous-total-input-tokens 6000 --total-input-tokens 6500 --cache-read-tokens 4800 --test-send

# Record a measured value in the background (spawns a new session and exits 0 immediately)
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model "$MODEL" --gap "$GAP_SECONDS" --miss --detach
```

`--total-input-tokens` takes the total input token count of the response, and `--previous-total-input-tokens` takes that of the previous response in the same conversation. Both include tokens read from the cache (`input_tokens + cache_read_tokens` in an `agy` transcript). The previous total must be at least `4101`.

**Let the CLI keep the previous turn (`--conversation`):**

Call this once right after every turn. The CLI keeps the previous turn of each conversation and calculates the elapsed time and the previous total input itself:

```sh
node ~/.local/share/embercline/embercline-hook.mjs --record --conversation "$CONVERSATION_ID" \
  --model "$MODEL" --total-input-tokens "$TOTAL_INPUT_TOKENS" --cache-read-tokens "$CACHE_READ_TOKENS" --detach
```

- Pass a different name for each conversation that runs in parallel. Neither the name nor its SHA-256 is sent to the server.
- A turn that cannot be measured is not sent. Without `--detach`, the command prints `{"skipped": true, "reason": "<reason>"}` and exits 0. The reasons are `first_turn` (no previous turn within 60 minutes, or its send failed), `model_mismatch` (including an effort change), `input_tokens_decreased`, `input_too_short` (the previous total is 4,100 tokens or less), and `gap_out_of_range` (the previous turn is in the future).
- `--conversation` cannot be combined with `--gap`, `--previous-total-input-tokens`, `--hit`, or `--miss`.
- With `--test-send`, consecutive calls are evaluated in the same way without recording, and the saved turns of the same conversation without `--test-send` are not changed.

`--test-send` cannot be combined with `--detach`, because a detached send does not print the response. To check the result of a detached send, run `--status` and read `last_record`.

#### 3. Integration Notes for Custom Hooks

`--record --conversation` applies the exclusions below except settings changes. If you send observations in another way, or your hook can detect settings changes, implement them yourself.

- **Batch per turn or detach**: Send all steps from a turn in `{ "observations": [...] }` requests, or spawn the sender in a detached session (`--detach`) so hook exit does not interrupt HTTP requests. Split the queue into requests of up to 64 items and 16 KiB each.
- **Advance cursors after HTTP `2xx`**: Each time a request receives an HTTP `2xx` response, advance your local log cursor past the items in that request.
- **Exclude self-induced cache misses**: Skip the first turn of a conversation, turns immediately following a model or effort change, turns with settings changes, and turns where `total_input_tokens` is less than `previous_total_input_tokens`.
- **Exclude short conversations**: Skip turns whose previous total input is 4,100 tokens or less. This also applies when you send `cache_hit`, because the server cannot check the token count in that form.
- **Exclude out-of-range observations before sending**: Skip observations whose `gap_seconds` is outside `0..3600`, such as the first response after more than an hour away, and observations that are more than 3600 seconds old when sent (`age_seconds`). Advance the cursor past skipped observations so that they do not stay at the head of the queue.
- **Resend unchanged only after temporary failures**: Resend the same request after HTTP `429`, HTTP `5xx`, or a network error. After HTTP `400`, the same request is rejected again: remove the items listed in `errors[].index`, or stop sending.
- **Set a `User-Agent`**: Send a `User-Agent` that identifies your client (e.g. `my-harness/1.0`). On servers hosted on Cloudflare, Browser Integrity Check can reject the default value of some HTTP libraries, such as Python's `urllib`, with HTTP `403`.

---

### Fetching Snapshot JSON

#### 1. Bundled CLI (default: batch-send unsent observations and fetch)

```sh
node ~/.local/share/embercline/embercline-hook.mjs --resolution 5 --window 60 --region self
```

Reads `agy` transcripts updated within the last 60 minutes (or a specific file via `--transcript <path>`). Unsent observations are sent in chunks of up to 64 items via `POST /api/v1/observations` (`{ "observations": [...] }`), with `query` attached on the final chunk so `WeatherSnapshot` JSON is printed to `stdout` in the same round trip; if 0 observations are pending, it fetches `GET /api/v1/weather` and prints the same JSON format. Cursors in `state.json` advance only after HTTP `2xx` responses, so failed deliveries remain eligible for retry on the next run. It shares `state.json` with the `Stop` hook and does not read `stdin`.

#### 2. Read-only fetch without sending (`--read-only` / `curl`)

For environments without `agy` logs or when you only want to retrieve statistics without sending observations:

```sh
EMBERCLINE_URL="https://embercline.uyuris.dev" \
  node ~/.local/share/embercline/embercline-hook.mjs --read-only --resolution 5 --window 60 --region self
```

`--read-only` does not read transcripts or read/write `state.json`. You can also query the HTTP endpoint directly:

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?resolution_minutes=5&window_minutes=60&region=self"
```

`region=self` (`--region self` in the CLI) selects the region of the connection that sends the request, determined in the same way as for recorded observations. The response shows the resolved name in `filters.region`. To read a specific region, pass `APAC`, `NAM`, `EUR`, or `OTHER`.

#### 3. Filter by elapsed time (`gap_seconds` / `--gap`)

Pass the number of seconds since the previous request (integer, `0..3600`) to aggregate only the elapsed-time bucket that contains it:

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?model=gemini-4-neon&region=self&resolution_minutes=5&gap_seconds=420"
node ~/.local/share/embercline/embercline-hook.mjs --read-only --model gemini-4-neon --region self --resolution 5 --gap 420
```

With `resolution_minutes=5`, `gap_seconds=420` selects the `300..600` second bucket. `gap_hit_rate` is the hit rate of that bucket, and `gap_trend_delta` is its half-window delta. Read `gap_hit_rate` together with `total_samples`: the rate is `1` even when it comes from a single hit. If the bucket has no observations, the response contains `total_samples: 0`, `gap_hit_rate: null`, `gap_trend_delta: null`, and `series: []`.

Without `gap_seconds` (`--gap` in the CLI), `gap_hit_rate` and `gap_trend_delta` are `null`. In JavaScript, comparing `null` with a number does not raise an error (`null >= 0.8` is `false`), so specify `gap_seconds` and check for `null` before comparing the rate.

With `--record`, `--gap` is the elapsed time of the observation being sent.

#### 4. Local inspection (`--dry-run`) and CLI options (`--help`)

Without a path, `--dry-run` prints the observations that the bundled CLI would send if you ran it without a mode flag, without network requests or file writes:

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run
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
          "route": "agy-cli",
          "gap_seconds": 420,
          "age_seconds": 480,
          "cache_hit": true,
          "read_ratio_band": "75_100"
        },
        {
          "model": "gemini-4-neon",
          "route": "agy-cli",
          "gap_seconds": 420,
          "age_seconds": 60,
          "cache_hit": true,
          "read_ratio_band": "75_100"
        }
      ]
    }
  ],
  "excluded_steps": {
    "first_turn": 1
  }
}
```

- `batches` — The request bodies in sending order, up to 64 observations each (`[]` if nothing is pending).
- `evaluated_at` — The time (Unix epoch seconds) used to calculate `age_seconds`. When the observations are sent, `age_seconds` is recalculated from the time of sending.
- `pending_observations` and `excluded_steps` — The number of observations in `batches`, and the number of excluded steps by reason among the steps not yet processed.
- `endpoint_url` — The destination (`null` if not configured).

With a path, `--dry-run` prints how each response in that transcript is evaluated. This output is for local diagnosis and includes the conversation ID. `--help` prints all modes and options without network or state access:

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run /path/to/transcript.jsonl
node ~/.local/share/embercline/embercline-hook.mjs --help
```

To check how the server interprets a value, use `--record` with `--test-send`.

`--version` prints the version of the installed CLI without network or state access.

#### `WeatherSnapshot` JSON Example & Fields

Example output for `--resolution 5 --window 60 --region self` from a connection in `APAC` (excerpt). `buckets` lists, in ascending order, only the elapsed-time ranges with at least 1 observation; ranges without observations are omitted:

```json
{
  "generated_at": "2026-12-22T03:00:00.000Z",
  "window_minutes": 60,
  "resolution_minutes": 5,
  "filters": {
    "model": null,
    "region": "APAC",
    "route": null,
    "gap_seconds": null,
    "gap_bucket_seconds": null
  },
  "caller_region": "APAC",
  "available_models": ["gemini-4-neon", "gemini-4-carbon"],
  "available_regions": ["APAC", "NAM", "EUR"],
  "available_routes": ["agy-cli"],
  "total_samples": 412,
  "evicted_samples": 0,
  "gap_hit_rate": null,
  "gap_trend_delta": null,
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
- `filters` — The conditions applied to the snapshot (`null` when not specified). `gap_seconds` is the requested value, and `gap_bucket_seconds` is the selected bucket as `[start, end]` in seconds. With `region=self`, `region` is the resolved region name.
- `caller_region` — The region of the connection that sent the request. It is returned regardless of the `region` filter.
- **Half-window split**: The recent half covers the latest `floor(window_minutes / 2)` minute slots, and the earlier half covers the older `window_minutes - floor(window_minutes / 2)` minute slots (for odd `window_minutes`, the earlier half has 1 more minute slot than the recent half).
- `evicted_samples` — Number of observations inside `window_minutes` that were removed because the server reached its limit on models, routes, or keys per minute. Filters do not change this value.
- **Minimum display sample count**: By default (`1` sample, configurable via `EMBERCLINE_MIN_SERIES_SAMPLES`), models or routes with fewer than the threshold observations inside `window_minutes` are omitted from `available_models`, `available_routes`, `available_regions`, `series`, `total_samples`, `gap_hit_rate`, and `gap_trend_delta`.
- `gap_hit_rate` / `gap_trend_delta` — Hit rate and half-window delta of the bucket selected by `gap_seconds`. Both are `null` when `gap_seconds` is not specified or the bucket has no observations. `gap_trend_delta` is also `null` when either half has no observations.
- `series[].buckets[]`:
  - `gap_min_seconds` / `gap_max_seconds` — Elapsed seconds since the previous request covered by the bucket.
  - `hits` / `total` / `hit_rate` — Hit count, total count, and hit rate over the full `window_minutes`.
  - `earlier_hits` / `earlier_total` — Observations recorded in the older half of `window_minutes`.
  - `recent_hits` / `recent_total` — Observations recorded in the newer half of `window_minutes`.
  - `trend_delta` — `recent_hits / recent_total - earlier_hits / earlier_total` (`null` when either half has 0 observations).

---

### Sent Data & Retention

- **Accepted observation fields**: Each element in `observation` or `observations[]` accepts only keys from `{ model, route, gap_seconds, age_seconds, cache_hit, read_ratio_band, previous_total_input_tokens, total_input_tokens, cache_read_tokens }` (unknown keys return HTTP `400`). `route` defaults to `"custom"`. `age_seconds` (integer, `0..3600`, default `0`) is how many seconds before the request the response occurred; the server counts the observation in that minute. Provide either `cache_hit` (with optional `read_ratio_band`) or all three raw token counts: `previous_total_input_tokens` (the total input tokens of the previous response, an integer of at least `4101`), `total_input_tokens` (the total input tokens of this response, an integer not less than `previous_total_input_tokens`), and `cache_read_tokens` (the input tokens read from the cache, an integer from `0` to `total_input_tokens`). Both totals include cache reads and cache writes. A missing count or a value outside these ranges returns HTTP `400`. `cache_hit` is `true` when `cache_read_tokens` exceeds 50% of `previous_total_input_tokens`; exact 50% is `false`. Prompt text, file paths, conversation IDs, user identifiers, and local settings hashes are not sent.
- **Model & route normalization**: A single trailing effort suffix matching `-(minimal|low|medium|high|xhigh)` is stripped from `model` after trimming and lowercasing; the resulting base model name must match `^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$` (2–64 characters). `route` must match `^[a-z0-9][a-z0-9._-]{1,31}$` (2–32 characters). Invalid formats or unknown keys return HTTP `400`.
- **Region & 60-minute retention**: The server maps Cloudflare's continent code (`cf.continent`) to 4 regions and does not store IP addresses: `AS` (Asia) and `OC` (Oceania) → `APAC`, `NA` (North America) → `NAM`, `EU` (Europe) → `EUR`, and all others, including `AF` (Africa), `SA` (South America), and `AN` (Antarctica) → `OTHER`. No external database (D1 / R2) is used; data is held in a 60-minute SQLite ring in a Durable Object, where entries older than 60 minutes are excluded from reads and overwritten.
- **Local exclusion rules**: `client/filter.mjs` reads regular `transcript.jsonl` files backward from the end to the saved cursor, or to 60 minutes ago when there is no cursor (up to 8 MiB per run), and excludes: (1) the first response of a conversation, (2) raw model string change including effort suffix, (3) `<USER_SETTINGS_CHANGE>` between turns, (4) decreased or non-positive total input tokens (`input_tokens + cache_read_tokens` in the transcript), (5) all unsent responses when the local SHA-256 hash of 4 settings files has changed since the last run (`.gemini/antigravity-cli/settings.json`, `.gemini/config/config.json`, `.gemini/config/hooks.json`, `.gemini/config/mcp_config.json`; when `.gemini/antigravity-cli/settings.json` is a JSON object, its top-level `showFeedbackSurvey`, `title`, and `trustedWorkspaces`, its key order, and its whitespace are not compared), (6) turns older than 60 minutes or abnormal future timestamps, (7) elapsed gaps outside `0..3600` seconds, (8) model names that do not match the base model format after stripping one effort suffix, (9) responses whose preceding response cannot be confirmed because of an invalid row or the read limit, (10) responses from before the installation time recorded in `state.json` (`before_install`), and (11) responses whose preceding total input is 4,100 tokens or less (`input_too_short`), because `agy` (Gemini 4) recomputes about 2,048 tokens at the end of the input on every turn and the hit result cannot show whether the cache was still active.

---

### API, Self-Hosting & Local Development

- `GET /api/v1/health` — Returns `200 {"ok":true,"service":"embercline"}`.
- `POST /api/v1/observations` — Requires `Content-Type: application/json` (16 KiB body limit; returns `415` for non-JSON `Content-Type` and `403` for cross-origin browser headers). Accepts `{ observation, query?, dry_run? }` or `{ observations: [1..64], query?, dry_run? }` and returns `{ accepted, recorded, accepted_count, normalized_model, normalized_models, region, interpreted }` (plus `snapshot` when `query` is provided). `dry_run: true` returns `recorded: false` without recording. Invalid requests return HTTP `400` with `{ error, message, errors: [{ index, field, reason }] }`; the per-client rate limit applies to both forms.
- `GET /api/v1/weather` — Returns `WeatherSnapshot` (`?resolution_minutes=1..10&window_minutes=5..60&model=...&region=APAC|NAM|EUR|OTHER|self&route=...&gap_seconds=0..3600`, 20-second cache; returns HTTP `429` with `Retry-After` when per-client rate limits are reached).
- `OPTIONS /api/v1/{health,observations,weather}` — Returns `204` with read CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`).
- All `/api/*` responses include `X-Embercline-Client-Version`, the version of the CLI that the server distributes.
- **Self-hosting**: `wrangler.jsonc` contains no hardcoded Account ID, Zone ID, or custom domain routes, and sets `"workers_dev": false`. To deploy to your own Cloudflare account:
  - Custom domain: `CLOUDFLARE_ACCOUNT_ID=<account_id> pnpm exec wrangler deploy --domains <your-domain>`
  - Or enable `workers_dev` in your fork's `wrangler.jsonc` and run `pnpm exec wrangler deploy`.
  - Optional environment variables: `EMBERCLINE_MIN_SERIES_SAMPLES` (server, positive integer, default `1`), `EMBERCLINE_DAILY_WRITE_CAP` / `EMBERCLINE_MONTHLY_WRITE_CAP` (server, positive integers, SQLite rows written per UTC day / month, defaults `90000` / `27000000`; `POST` returns HTTP `503` after the cap is reached, while `GET` continues), `VITE_GITHUB_REPO_URL` (Web build time, `https:` / `http:` URL, default `https://github.com/uyuris/embercline`; set to `""` to hide the GitHub link button).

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

- **Pull Requests**: Because this is a one-way mirror, Pull Requests are not accepted. You are free to fork and modify this project under the terms of the MIT License.
- **Issues**: Issues are open for bug reports and feedback, which are read as reference. Individual replies and fixes are not guaranteed.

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

- **対応環境**: macOS / Linux 等の POSIX 環境＋Node.js 22+。`client/install.sh` は Windows ネイティブ環境には対応していません。
- **接続先プロトコル**: 接続先 URL は `https://` を指定します（`http://` はループバックの `127.0.0.1`・`localhost`・`[::1]` のみ使用できます）。
- リリースタグを手元に取得してコードを確認してから導入する方法と、配信スクリプトを直接実行する方法のどちらでも導入できます。

**リリースタグを取得・確認してから導入:**

```sh
git clone --branch v0.1.5 --depth 1 https://github.com/uyuris/embercline.git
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

**自動送信を有効にする前に、送信内容を確認する:**

1. `Stop` フックを登録せずに導入します。

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev" --no-hook
```

2. `agy` で何ターンか実行してから、送信予定のリクエスト本文を表示します。通信もファイルへの書き込みも行いません。

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run
```

   導入より前の応答と、会話の最初の応答は送信されないため、`batches` には入りません。

3. 配置済みの `install.sh` を `--no-hook` なしで実行し、`Stop` フックを登録します。フックは、ターンが終わるたびに、直近 60 分のすべての会話の未送信の観測を送信します。

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev"
```

**手元に配置されるファイル（6 パス）:**

1. `~/.local/share/embercline/{filter.mjs,embercline-hook.mjs,install.sh}`（`EMBERCLINE_INSTALL_DIR`）— CLI スクリプトと、アンインストールに使う導入スクリプトの複製
2. `~/.config/embercline/config.json`（`EMBERCLINE_CONFIG_FILE`、権限 `0600`）— 接続先 URL 設定
3. `~/.gemini/config/hooks.json`（`AGY_HOOKS_FILE`）— 既定では `agy` の毎ターン終了時にバックグラウンドで未送信観測をバッチ送信する `hooks.embercline` `Stop` フック（`node '.../embercline-hook.mjs' --hook`）を登録します。`--no-hook` を付けて実行した場合は、CLI スクリプト・`config.json`・`state.json` を配置し、`hooks.embercline` を登録しません。すでに `hooks.json` に登録されているときは、その項目だけを取り除きます。
4. `~/.local/state/embercline/state.json`（`EMBERCLINE_STATE_FILE`、権限 `0600`）— 導入時刻・会話別カーソル・ローカル設定ハッシュ・最後の送信結果を保存します。導入時刻より前の応答は送信されません。
5. `~/.local/state/embercline/record-status.json`（`state.json` と同じディレクトリ、権限 `0600`）— 最後に実行した `--record` の送信結果です。`--record` を使ったときに書き込まれます。モデル名・経過秒・トークン数・ヒット判定は含みません。
6. `~/.local/state/embercline/record-conversations.json`（`state.json` と同じディレクトリ、権限 `0600`）— 会話ごとの前回のターンの記録です。`--record --conversation` を使ったときに書き込まれます。会話名の SHA-256・時刻・モデル名・総入力トークン数を含みます。60 分を過ぎた記録は、次の書き込みのときに削除されます。

書き込み先を変えるときは、かっこ内の環境変数に絶対パスを指定します。`/` で始まらない値を指定すると、`install.sh` は何も書き換えずに終了します。

導入が完了すると、送信先 URL、送信する項目と送信しない項目、アンインストールと送信状況の確認に使うコマンド（実際のパス入り）が表示されます。

**自動送信の一時停止と再開:**

配置済みの `install.sh` を `--no-hook` 付きで実行します。`hooks.json` から `hooks.embercline` の項目だけを取り除き、CLI スクリプト・`config.json`・`state.json` は残します。

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev" --no-hook
```

再開するときは、`--no-hook` なしで実行します。

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev"
```

フックが登録されているかどうかは、`--status` の出力の `stop_hook_registered` で確認できます。停止中でも、モードのフラグを付けずに CLI を実行すると、未送信の観測が送信されます。停止と再開では `hooks.json` が変わるため、その時点で未送信の応答は除外されます（「ローカル抽出の除外条件」の（5））。

**アンインストール:**

配置済みの複製を `--uninstall` 付きで実行します。通信は行わず、配置したスクリプト・`config.json`・`state.json`・`record-status.json`・`record-conversations.json` と、`hooks.json` 内の `hooks.embercline` キーのみを削除します（他のフック設定は保持されます）。

```sh
sh ~/.local/share/embercline/install.sh --uninstall
```

手動で削除する場合は、`~/.local/share/embercline`・`~/.config/embercline/config.json`・`~/.local/state/embercline` および `~/.gemini/config/hooks.json` 内の `hooks.embercline` キーを削除してください。

**導入済みの環境の更新:**

導入のコマンドをもう一度実行します。

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

リポジトリを取得して導入した場合は、更新したリポジトリで `sh client/install.sh --url "https://embercline.uyuris.dev"` を実行します。正常な `state.json` はそのまま引き継がれ、送信済みの観測は再送されません。内容が不正な `state.json` や形式の異なる `state.json` は、その時点を導入時刻として作り直され、その旨が 1 行表示されます。

導入済みの CLI とサーバーのバージョンが異なる場合、モードのフラグを付けない実行・`--read-only`・`--record` では、両方のバージョンと更新のコマンドが標準エラーに 1 行表示されます。コマンドには `config.json` に保存されたサーバーの URL が使われ、自動送信を停止しているときは `--no-hook` が付きます。`Stop` フック・`--send`・`--record --detach` では表示されません。バージョンは手元で比較し、CLI のバージョンはサーバーへ送信しません。

**送信状況の確認（`--status`）:**

`agy` のターンが終了したあとに実行すると、手元の送信状況を表示します。通信もファイルへの書き込みも行いません。

```sh
node ~/.local/share/embercline/embercline-hook.mjs --status
```

```json
{
  "client_version": "0.1.5",
  "endpoint_url": "https://embercline.uyuris.dev",
  "stop_hook_registered": true,
  "last_send": {
    "attempted_epoch": 1797908400,
    "ok_epoch": 1797908400,
    "result": "ok",
    "http_status": 200,
    "sent_count": 3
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
- `last_send` — 最後に試行した送信の結果です（試行が無ければ `null`）。`result` は `ok`・`http_error`・`network_error` のいずれか、`ok_epoch` は最後に成功した時刻で、その後に失敗しても保持されます。`sent_count` は、その実行で受理された観測の件数です。
- `last_record` — 最後に実行した `--record`（`--detach` を含む）の送信結果です（無ければ `null`）。項目は `last_send` と同じ 5 つです。`--record --conversation` がターンを送信しなかったとき、`result` は `skipped` になります。`--test-send` は含みません。
- `recent` — 直近 60 分以内に更新されたトランスクリプトの集計です。`sent_steps` は保存済みカーソルまでのステップのうち除外されなかった件数、`pending_observations` は未送信の件数、`excluded_steps` は除外したステップの理由別の件数です。会話の最初の応答は、経過時間の起点となる前回のリクエストが無いため、`first_turn` として集計され、送信されません。

**用途別の完了地点:**

- **対話利用のみ**（観測送信と Web 画面閲覧）: `install.sh` の実行で完了です。追加の CLI 実行は不要です。
- **ハーネス・スクリプト連携**: 下の HTTP API または `--record` から観測を送信し、`WeatherSnapshot` JSON を取得します。

---

### 自作クライアント・ハーネスからの観測送信（クイックスタート）

`POST /api/v1/observations` はアカウント登録や API キーなしで `curl`・スクリプト・独自フックから `application/json` を送信できます。既定の最小表示サンプル数は `1` 件のため、初回 1 件の記録後から `GET /api/v1/weather` および Web 画面へ反映されます。

`"dry_run": true`（同梱 CLI では `--test-send`）を付けると、サーバーは値の検証と正規化を実行し、観測を記録せずに解釈結果を返します。以下の例はこの形式です。

#### 1. インストール不要の `curl` ワンライナー

**最短 3 項目（`route` 省略時は `"custom"`）:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observation":{"model":"gemini-4-neon","gap_seconds":420,"cache_hit":true}}'
```

**生トークン数形式（サーバー側で `cache_read_tokens * 2 > previous_total_input_tokens` を判定）:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observation":{"model":"gemini-4-neon","gap_seconds":420,"previous_total_input_tokens":6000,"total_input_tokens":6500,"cache_read_tokens":4800}}'
```

`total_input_tokens` はその応答の総入力トークン数、`previous_total_input_tokens` は同じ会話の直前の応答の総入力トークン数です。直前までの文脈の過半をキャッシュから読めたかどうかを判定するため、そのターンで新しく加えた入力の量は結果に影響しません。どちらもキャッシュから読んだ分を含みます。`agy` のトランスクリプトでは、応答の `input_tokens + cache_read_tokens` が総入力です。

`previous_total_input_tokens` は `4101` 以上を指定します。`agy`（Gemini 4）では、キャッシュが有効なときも、入力の末尾の約 2,048 トークンが毎回再計算されます。直前の総入力が 4,100 トークン以下だと、キャッシュから読んだ量が過半に届かず、キャッシュが残っていたかどうかを判定できないためです。

**1 ターン一括バッチ送信（1 リクエスト 1〜64 件、ボディ上限 16 KiB）:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observations":[{"model":"gemini-4-neon","route":"my-harness","gap_seconds":120,"cache_hit":true},{"model":"gemini-4-neon","route":"my-harness","gap_seconds":600,"previous_total_input_tokens":5000,"total_input_tokens":9000,"cache_read_tokens":4000}]}'
```

**最初の例に対する応答:**

```json
{
  "accepted": true,
  "recorded": false,
  "accepted_count": 1,
  "normalized_model": "gemini-4-neon",
  "normalized_models": ["gemini-4-neon"],
  "region": "APAC",
  "interpreted": [
    {
      "model": "gemini-4-neon",
      "route": "custom",
      "region": "APAC",
      "gap_seconds": 420,
      "gap_bucket_seconds": [420, 480],
      "cache_hit": true,
      "read_ratio_band": "75_100"
    }
  ]
}
```

- `recorded` — `dry_run` が `true` のときは `false`、観測を記録したときは `true` です。
- `interpreted[]` — 送信順に、観測 1 件につき 1 要素を返します。正規化後の `model` と `route`、接続元から判定した `region`、`gap_seconds` と該当する 1 分単位の集計区間（`gap_bucket_seconds`）、ヒット判定（`cache_hit`）、キャッシュ読取率の区分（`read_ratio_band`）を含みます。

**記録を開始するには**、`"dry_run": true` を外して実測値を送信します。応答の項目は同じで、`"recorded": true` になります。

トップレベルに `"query": {}`（またはフィルタ条件）を添えると、同じ応答に現在の `snapshot` を含めて返します。`query` には `GET /api/v1/weather` と同じ 6 項目（`resolution_minutes`・`window_minutes`・`model`・`region`・`route`・`gap_seconds`）を指定できます。`dry_run` のとき、`snapshot` に送信した値は含まれません。

**HTTP `400` の応答**

不正な観測が 1 件でもあると、そのリクエストの観測は 1 件も記録されません。`errors` には、不正な観測がすべて入ります。

```json
{
  "error": "invalid_request",
  "message": "Invalid observations: 2 of 3. First: index 1, gap_seconds: must be an integer between 0 and 3600",
  "errors": [
    {
      "index": 1,
      "field": "gap_seconds",
      "reason": "must be an integer between 0 and 3600"
    },
    {
      "index": 2,
      "field": "cache_read_tokens",
      "reason": "must not exceed total_input_tokens"
    }
  ]
}
```

- `errors[].index` — `observations` の中の位置（`0` 始まり。単件の `observation` では `0`）。
- `errors[].field` — 不正な項目。受け付けていないキーを含む場合は `"unknown"`、観測がオブジェクトでない場合は `"observation"` です。
- `errors[].reason` — その項目が満たす必要のある条件。1 件の観測に不正な項目が複数あれば、項目ごとに 1 要素になります。
- 不正な JSON、65 件以上の観測、不正な `query` など、観測の検証より前に拒否したときは、`errors` は空の配列です。理由は `message` に入ります。
- 送信された値と、受け付けていないキーの名前は、応答に含まれません。

#### 2. 同梱 CLI の `--record` モード

`agy` を実行するシェルスクリプトや自作ハーネスから、1 コマンドで観測を 1 件送信します。経過時間とヒット判定（またはトークン数）を直接指定する方法と、`--conversation` で会話名を渡し、前回のターンの保存と、経過時間・直前の総入力の計算を CLI に任せる方法があります。`--test-send` を付けると、記録せずに解釈結果を出力します。記録するときは `--test-send` を外します。

```sh
# 真偽値の解釈を確認（記録なし）
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 --hit --route my-harness --test-send

# 生トークン数の解釈を確認（記録なし）
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model gemini-4-neon --gap 420 \
  --previous-total-input-tokens 6000 --total-input-tokens 6500 --cache-read-tokens 4800 --test-send

# 実測値をバックグラウンドで記録（独立セッションで送信し、親プロセスは即座に exit 0 で終了）
node ~/.local/share/embercline/embercline-hook.mjs --record \
  --model "$MODEL" --gap "$GAP_SECONDS" --miss --detach
```

`--total-input-tokens` にはその応答の総入力トークン数、`--previous-total-input-tokens` には同じ会話の直前の応答の総入力トークン数を指定します。どちらもキャッシュから読んだ分を含みます（`agy` のトランスクリプトでは `input_tokens + cache_read_tokens`）。直前の総入力は `4101` 以上を指定します。

**前回のターンの記録を CLI に任せる（`--conversation`）:**

ターンが終わるたびに、直後に 1 回実行します。CLI が会話ごとに前回のターンを保存し、経過時間と直前の総入力を計算します。

```sh
node ~/.local/share/embercline/embercline-hook.mjs --record --conversation "$CONVERSATION_ID" \
  --model "$MODEL" --total-input-tokens "$TOTAL_INPUT_TOKENS" --cache-read-tokens "$CACHE_READ_TOKENS" --detach
```

- 並行する会話ごとに異なる名前を渡してください。名前もその SHA-256 も、サーバーへ送信しません。
- 計測できないターンは送信しません。`--detach` を付けないときは `{"skipped": true, "reason": "<理由>"}` を出力し、終了コード 0 で終わります。理由は `first_turn`（60 分以内に前回のターンが無い、または前回の送信に失敗した）・`model_mismatch`（effort の変更を含む）・`input_tokens_decreased`・`input_too_short`（直前の総入力が 4,100 トークン以下）・`gap_out_of_range`（前回のターンの時刻が未来）です。
- `--gap`・`--previous-total-input-tokens`・`--hit`・`--miss` とは併用できません。
- `--test-send` を付けると、記録せずに連続したターンの判定を確認できます。`--test-send` なしで保存した同じ会話の記録は変わりません。

`--detach` は応答を出力しないため、`--test-send` と同時に指定するとエラーになります。`--detach` で送った結果は、`--status` の `last_record` で確認できます。

#### 3. 独自フック実装時のポイント

下の除外のうち、設定変更以外は `--record --conversation` が判定します。ほかの方法で送る場合と、フックで設定変更を検知できる場合は、自分で除外してください。

- **ターン単位のバッチ送信またはデタッチ起動**: 1 ターン分の複数ステップを `{ "observations": [...] }` へまとめて送るか、`--detach` で独立セッションへ切り離して起動すると、フック終了時の通信中断を避けられます。未送信の観測は、1 リクエストあたり 64 件以内かつ 16 KiB 以内に分けて送信してください。
- **HTTP `2xx` 受理後のカーソル更新**: HTTP `2xx` を受け取るたびに、そのリクエストに含めた分だけローカルの読み取り位置を進めてください。
- **自己起因ミスの除外**: 会話の初回応答、モデル・effort 変更直後、設定変更直後、および総入力トークン数（`total_input_tokens`）が直前の応答（`previous_total_input_tokens`）より減少したターンは送信対象から除外してください。
- **短い対話の除外**: 直前の総入力が 4,100 トークン以下のターンは送信対象から除外してください。`cache_hit` の形式ではサーバーがトークン数を確認できないため、この形式で送るときも同じです。
- **範囲外の観測を送信前に除外**: `gap_seconds` が `0..3600` の範囲外の観測（1 時間を超えて席を空けた後の最初の応答など）と、送信する時点で発生から 3600 秒を超えた観測（`age_seconds`）は、送信対象から除外してください。除外した分も読み取り位置を進めると、未送信の先頭に残りません。
- **同じ内容で再送するのは一時的な失敗だけ**: HTTP `429`・`5xx`・通信エラーのときは、同じリクエストを再送できます。HTTP `400` は同じ内容で再送しても受理されないため、`errors[].index` が示す観測を除くか、送信を止めてください。
- **`User-Agent` の明示**: クライアントを識別できる `User-Agent`（例: `my-harness/1.0`）を付けて送信してください。Cloudflare でホストしたサーバーでは、Python の `urllib` など一部の HTTP ライブラリの既定値が、Browser Integrity Check により HTTP `403` で拒否されることがあります。

---

### 集計 JSON の取得

#### 1. 同梱 CLI の既定実行（未送信観測のバッチ送信つき取得）

```sh
node ~/.local/share/embercline/embercline-hook.mjs --resolution 5 --window 60 --region self
```

直近 60 分以内に更新された `agy` トランスクリプト（または `--transcript <path>` 指定ファイル）を読み、未送信の有効観測があれば最大 64 件単位のバッチで `POST /api/v1/observations`（`{ "observations": [...] }`）へ送信します。最終チャンクのみ `query` を添えて最新 `WeatherSnapshot` JSON を標準出力へ返し、未送信が 0 件のときは `GET /api/v1/weather` で同一形式の JSON を返します。`state.json` のカーソルは HTTP `2xx` で受理されたチャンク末尾までのみ進むため、送信失敗分は次回実行時に再送対象として残ります。`Stop` フックと同じ `state.json` を参照し、標準入力は読みません。

#### 2. 送信なしの取得のみ（`--read-only` / `curl`）

`agy` ログを持たない環境や、観測を送信せず集計だけ取得したい場合は `--read-only` または `curl` を使います。

```sh
EMBERCLINE_URL="https://embercline.uyuris.dev" \
  node ~/.local/share/embercline/embercline-hook.mjs --read-only --resolution 5 --window 60 --region self
```

`--read-only` はトランスクリプトや `state.json` を読み書きせず `GET` のみ実行します。HTTP API を直接呼ぶ場合:

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?resolution_minutes=5&window_minutes=60&region=self"
```

`region=self`（CLI では `--region self`）は、リクエストの接続元の地域を選びます。地域は観測を記録するときと同じ方法で判定し、応答の `filters.region` に判定後の地域名を返します。特定の地域を読むときは `APAC`・`NAM`・`EUR`・`OTHER` を指定します。

#### 3. 経過時間での絞り込み（`gap_seconds` / `--gap`）

前回リクエストからの経過秒（`0..3600` の整数）を指定すると、その秒数を含む区間だけを集計します。

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?model=gemini-4-neon&region=self&resolution_minutes=5&gap_seconds=420"
node ~/.local/share/embercline/embercline-hook.mjs --read-only --model gemini-4-neon --region self --resolution 5 --gap 420
```

`resolution_minutes=5` で `gap_seconds=420` を指定すると、`300..600` 秒の区間が対象になります。`gap_hit_rate` はその区間のヒット率、`gap_trend_delta` は前後半期の差分です。`gap_hit_rate` は `total_samples` と合わせて読んでください。ヒットが 1 件だけでも `1` になります。区間に観測が無いときは、`total_samples: 0`・`gap_hit_rate: null`・`gap_trend_delta: null`・`series: []` を返します。

`gap_seconds`（CLI では `--gap`）を指定しないとき、`gap_hit_rate` と `gap_trend_delta` は `null` です。JavaScript では `null` と数値を比較してもエラーにならず、`null >= 0.8` は `false` になります。`gap_seconds` を指定し、`null` でないことを確認してから率を比較してください。

`--record` と組み合わせた `--gap` は、送信する観測の経過秒です。

#### 4. 送信前のローカル抽出確認（`--dry-run`）とオプション確認（`--help`）

パスを付けない `--dry-run` は、同梱 CLI の既定実行で送信される観測を、リクエスト本文の形で表示します。通信もファイルへの書き込みも行いません。

```sh
node ~/.local/share/embercline/embercline-hook.mjs --dry-run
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
          "route": "agy-cli",
          "gap_seconds": 420,
          "age_seconds": 480,
          "cache_hit": true,
          "read_ratio_band": "75_100"
        },
        {
          "model": "gemini-4-neon",
          "route": "agy-cli",
          "gap_seconds": 420,
          "age_seconds": 60,
          "cache_hit": true,
          "read_ratio_band": "75_100"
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
node ~/.local/share/embercline/embercline-hook.mjs --dry-run /path/to/transcript.jsonl
node ~/.local/share/embercline/embercline-hook.mjs --help
```

サーバーでの値の解釈を確認するには、`--record` に `--test-send` を付けて実行します。

`--version` は、導入済みの CLI のバージョンを表示します。通信も状態の読み書きも行いません。

#### `WeatherSnapshot` JSON 実例とフィールド説明

`APAC` から接続して `--resolution 5 --window 60 --region self` を実行したときの返却例（抜粋）です。`buckets` には観測が 1 件以上ある経過時間の区間だけが昇順で入り、未観測の区間は省略されます。

```json
{
  "generated_at": "2026-12-22T03:00:00.000Z",
  "window_minutes": 60,
  "resolution_minutes": 5,
  "filters": {
    "model": null,
    "region": "APAC",
    "route": null,
    "gap_seconds": null,
    "gap_bucket_seconds": null
  },
  "caller_region": "APAC",
  "available_models": ["gemini-4-neon", "gemini-4-carbon"],
  "available_regions": ["APAC", "NAM", "EUR"],
  "available_routes": ["agy-cli"],
  "total_samples": 412,
  "evicted_samples": 0,
  "gap_hit_rate": null,
  "gap_trend_delta": null,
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
- `filters` — 適用した条件（未指定は `null`）。`gap_seconds` は指定した秒数、`gap_bucket_seconds` は対象になった区間 `[開始秒, 終了秒]` です。`region=self` のとき、`region` は判定後の地域名です。
- `caller_region` — リクエストの接続元の地域。`region` の絞り込みに関係なく返します。
- **前後半期の分割**: 後半半期は直近 `floor(window_minutes / 2)` 分スロット、前半半期は古い側 `window_minutes - floor(window_minutes / 2)` 分スロットです（`window_minutes` が奇数の場合は前半半期が 1 分スロット多くなります）。
- `evicted_samples` — モデル・ルート・1 分あたりのキーの上限に達したために取り除かれた、`window_minutes` 内の観測件数です。絞り込みの条件では変わりません。
- **最小表示サンプル数**: 既定 `1` 件（環境変数 `EMBERCLINE_MIN_SERIES_SAMPLES` で変更可能）未満のモデル・ルートは、`window_minutes` 内の集計結果（`available_models`・`available_routes`・`available_regions`・`series`・`total_samples`・`gap_hit_rate`・`gap_trend_delta`）に含まれません。
- `gap_hit_rate` / `gap_trend_delta` — `gap_seconds` で選んだ区間のヒット率と前後半期の差分。`gap_seconds` を指定しないときと、区間に観測が無いときは、どちらも `null` です。`gap_trend_delta` は、前後半期のどちらかに観測が無いときも `null` です。
- `series[].buckets[]`:
  - `gap_min_seconds` / `gap_max_seconds` — 前回リクエストからの経過秒区間。
  - `hits` / `total` / `hit_rate` — 時間幅全体のヒット数・総数・ヒット率。
  - `earlier_hits` / `earlier_total` — `window_minutes` の前半半期（古い側の半期）に記録された観測数。
  - `recent_hits` / `recent_total` — 後半半期（直近側の半期）に記録された観測数。
  - `trend_delta` — `recent_hits / recent_total - earlier_hits / earlier_total` のヒット率差分（いずれかの半期が 0 件のときは `null`）。

---

### 送信データと保存期間

- **受理する観測項目**: `observation` または `observations[]` の各要素は `{ model, route, gap_seconds, age_seconds, cache_hit, read_ratio_band, previous_total_input_tokens, total_input_tokens, cache_read_tokens }` のキーのみを受け付け、未知のキーは HTTP `400` を返します。`route` 省略時は `"custom"` を適用します。`age_seconds`（`0..3600` の整数、省略時は `0`）は、その応答が送信の何秒前に起きたかを表し、サーバーは該当する分に集計します。ヒット判定は `cache_hit`（`read_ratio_band` は任意）または生トークン数の 3 項目で指定します。`previous_total_input_tokens` は直前の応答の総入力トークン数（`4101` 以上の整数）、`total_input_tokens` はその応答の総入力トークン数（`previous_total_input_tokens` 以上の整数）、`cache_read_tokens` はキャッシュから読み取った入力トークン数（`0` 以上 `total_input_tokens` 以下の整数）です。どちらの総入力も、キャッシュの読取分と書込分を含みます。3 項目のどれかが欠けたときと範囲外のときは、HTTP `400` を返します。`cache_read_tokens` が `previous_total_input_tokens` の 50% を超える場合に `true`、50% ちょうどは `false` と判定します。プロンプト本文・ファイルパス・会話 ID・利用者識別子・ローカル設定ハッシュは送信されません。
- **モデル名とルートの正規化**: `model` は前後空白除去・小文字化のうえ末尾のエフォート接尾辞 `-(minimal|low|medium|high|xhigh)` を最大 1 回除去し、残るベースモデル名が `^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$`（2〜64 文字）に一致することを検証します。`route` は `^[a-z0-9][a-z0-9._-]{1,31}$`（2〜32 文字）です。形式外や未知のキーは HTTP `400` を返します。
- **地域変換と 60 分保持**: サーバーは Cloudflare の大陸コード（`cf.continent`）を 4 地域へ変換し、IP アドレスを保存しません。`AS`（アジア）と `OC`（オセアニア）は `APAC`、`NA`（北米）は `NAM`、`EU`（欧州）は `EUR`、`AF`（アフリカ）・`SA`（南米）・`AN`（南極）などそのほかは `OTHER` です。外部 DB（D1 / R2）は使わず Durable Object 内 SQLite の 60 分枠で保持し、60 分を超えた観測は読み出し対象から外れ上書き消去されます。
- **ローカル抽出の除外条件**: `client/filter.mjs` は通常ファイルの `transcript.jsonl` を、末尾から保存済みカーソルまで（カーソルが無ければ 60 分前まで。1 回の上限は 8 MiB）遡って読み取り、（1）会話の先頭応答、（2）effort を含むモデル文字列の変化、（3）ターン間の `<USER_SETTINGS_CHANGE>`、（4）総入力トークン（`transcript.jsonl` の `input_tokens + cache_read_tokens`）の減少・0 以下、（5）4 設定ファイル（`.gemini/antigravity-cli/settings.json`・`.gemini/config/config.json`・`.gemini/config/hooks.json`・`.gemini/config/mcp_config.json`）のローカル SHA-256 が前回の実行から変わったときの未送信の応答すべて（`.gemini/antigravity-cli/settings.json` が JSON オブジェクトのときは、最上位の `showFeedbackSurvey`・`title`・`trustedWorkspaces` と、キーの順・空白の違いを比較に含めません）、（6）60 分超の過去ターン・異常未来時刻、（7）経過 `0..3600` 秒外、（8）エフォート接尾辞除去後にモデル名形式へ一致しないもの、（9）不正な行または読み取りの上限により直前の応答を確認できないもの、（10）`state.json` に記録した導入時刻より前の応答（`before_install`）、（11）直前の総入力が 4,100 トークン以下の応答（`input_too_short`。`agy`（Gemini 4）では入力の末尾の約 2,048 トークンが毎回再計算され、キャッシュが残っていたかどうかを判定できないため）、を送信から除外します。

---

### API 一覧・セルフホスト・ローカル開発

- `GET /api/v1/health` — `200 {"ok":true,"service":"embercline"}` を返します。
- `POST /api/v1/observations` — `Content-Type: application/json` を必須とし（ボディ上限 16 KiB、非 JSON は `415`、クロスオリジンブラウザヘッダ付きは `403`）、`{ observation, query?, dry_run? }` または `{ observations: [1..64], query?, dry_run? }` を受け取り、`{ accepted, recorded, accepted_count, normalized_model, normalized_models, region, interpreted }`（`query` 指定時は `snapshot` を同梱）を返します。`dry_run: true` のときは記録せずに `recorded: false` を返します。不正なリクエストには HTTP `400` と `{ error, message, errors: [{ index, field, reason }] }` を返します。クライアント単位のレート制限はどちらの形式にも適用されます。
- `GET /api/v1/weather` — `WeatherSnapshot` を返します（`?resolution_minutes=1..10&window_minutes=5..60&model=...&region=APAC|NAM|EUR|OTHER|self&route=...&gap_seconds=0..3600`、20 秒キャッシュ、クライアント単位の上限到達時は HTTP `429`＋`Retry-After`）。
- `OPTIONS /api/v1/{health,observations,weather}` — 読み取り用 CORS ヘッダ（`Access-Control-Allow-Origin: *`・`Access-Control-Allow-Methods: GET, HEAD, OPTIONS`）付きで `204` を返します。
- `/api/*` のすべての応答に、サーバーが配布している CLI のバージョンを示す `X-Embercline-Client-Version` ヘッダが付きます。
- **セルフホスト**: `wrangler.jsonc` に環境固有の Account ID・Zone ID・独自ドメインルートは含めておらず、`"workers_dev": false` を設定しています。自身の Cloudflare アカウントへデプロイする場合:
  - 独自ドメイン指定: `CLOUDFLARE_ACCOUNT_ID=<account_id> pnpm exec wrangler deploy --domains <your-domain>`
  - またはフォーク先の `wrangler.jsonc` で `workers_dev` を有効化して `pnpm exec wrangler deploy` を実行します。
  - 任意環境変数: `EMBERCLINE_MIN_SERIES_SAMPLES`（サーバー側、正の整数、既定 `1`）、`EMBERCLINE_DAILY_WRITE_CAP`・`EMBERCLINE_MONTHLY_WRITE_CAP`（サーバー側、正の整数。UTC の 1 日・1 か月に SQLite へ書き込む行数、既定 `90000`・`27000000`。上限に達すると `POST` は HTTP `503` を返し、`GET` は継続します）、`VITE_GITHUB_REPO_URL`（Web ビルド時、`https:` / `http:` URL、既定 `https://github.com/uyuris/embercline`。空文字 `""` 指定で GitHub リンクボタンを非表示）。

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

- **Pull Requests**: 一方向同期のミラーのため、受け付けていません。フォークと改変は、MIT License の条件の範囲で自由に行えます。
- **Issues**: 不具合報告やフィードバックの参考確認先として開放しています。個別の回答や対応は保証していません。

### ライセンス

[MIT License](LICENSE)
