# Harnesses and HTTP API

[日本語](harnesses-and-api.ja.md) | [README](../README.md)

How to fetch the statistics as JSON from scripts, and how to send observations from environments where the CLI cannot read the `agy` logs.

| Environment | Sending | Fetching |
|---|---|---|
| The CLI is installed where `agy` runs | No code required. The `Stop` hook or the default mode sends observations | [Default mode](#default-mode) |
| Fetching only | None | [`--read-only` or `GET /api/v1/weather`](#fetching-without-sending) |
| The CLI cannot read the `agy` logs | [`POST /api/v1/observations`](#sending-with-the-http-api) or [`--record`](#sending-with---record) | [`--read-only` or `GET /api/v1/weather`](#fetching-without-sending) |

## Fetching Statistics

### Default Mode

Run the CLI without a mode flag. It sends the unsent observations from the `agy` logs and prints the latest `WeatherSnapshot` JSON:

```sh
embercline --resolution 5 --window 60 --region self
```

Reads `agy` transcripts updated within the last 60 minutes (or a specific file via `--transcript <path>`). Unsent observations are sent in chunks of up to 64 items via `POST /api/v1/observations` (`{ "observations": [...] }`), with `query` attached on the final chunk so `WeatherSnapshot` JSON is printed to `stdout` in the same round trip; if 0 observations are pending, it fetches `GET /api/v1/weather` and prints the same JSON format. Cursors in `state.json` advance only after HTTP `2xx` responses, so failed deliveries remain eligible for retry on the next run. It shares `state.json` with the `Stop` hook and does not read `stdin`.

This works with or without the `Stop` hook. A response sent by one is not sent again by the other.

### Fetching Without Sending

```sh
EMBERCLINE_URL="https://embercline.uyuris.dev" \
  embercline --read-only --resolution 5 --window 60 --region self
```

`--read-only` does not read transcripts or read/write `state.json`. You can also query the HTTP endpoint directly:

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?resolution_minutes=5&window_minutes=60&region=self"
```

`region=self` (`--region self` in the CLI) selects the region of the connection that sends the request, determined in the same way as for recorded observations. The response shows the resolved name in `filters.region`. To read a specific region, pass `APAC`, `NAM`, `EUR`, or `OTHER`.

### Filtering by Elapsed Time

Pass the number of seconds since the previous request (integer, `0..3600`) to aggregate only the elapsed-time bucket that contains it:

```sh
curl -fsSL "https://embercline.uyuris.dev/api/v1/weather?model=gemini-4-neon&region=self&resolution_minutes=5&gap_seconds=420"
embercline --read-only --model gemini-4-neon --region self --resolution 5 --gap 420
```

With `resolution_minutes=5`, `gap_seconds=420` selects the `300..600` second bucket. `gap_hit_rate` is the hit rate of that bucket. Read `gap_hit_rate` together with `total_samples`: the rate is `1` even when it comes from a single hit. If the bucket has no observations, the response contains `total_samples: 0`, `gap_hit_rate: null`, and `series: []`.

Without `gap_seconds` (`--gap` in the CLI), `gap_hit_rate` is `null`. In JavaScript, comparing `null` with a number does not raise an error (`null >= 0.8` is `false`), so specify `gap_seconds` and check for `null` before comparing the rate.

### WeatherSnapshot

Example output for `--resolution 5 --window 60 --region self` from a connection in `APAC` (excerpt). `buckets` lists, in ascending order, only the elapsed-time ranges with at least 1 observation; ranges without observations are omitted:

```json
{
  "generated_at": "2026-12-22T03:00:00.000Z",
  "window_minutes": 60,
  "resolution_minutes": 5,
  "filters": {
    "model": null,
    "region": "APAC",
    "gap_seconds": null,
    "gap_bucket_seconds": null
  },
  "caller_region": "APAC",
  "available_models": ["gemini-4-neon", "gemini-4-carbon"],
  "available_regions": ["APAC", "NAM", "EUR"],
  "total_samples": 412,
  "evicted_samples": 0,
  "evicted_context_samples": 0,
  "gap_hit_rate": null,
  "series": [
    {
      "model": "gemini-4-neon",
      "region": "APAC",
      "total_samples": 268,
      "buckets": [
        {
          "gap_min_seconds": 0,
          "gap_max_seconds": 300,
          "hits": 91,
          "total": 96,
          "hit_rate": 0.9479
        },
        {
          "gap_min_seconds": 1800,
          "gap_max_seconds": 2100,
          "hits": 11,
          "total": 24,
          "hit_rate": 0.4583
        }
      ]
    }
  ],
  "context_series": [
    {
      "model": "gemini-4-neon",
      "context_tokens_band": "32k_128k",
      "total_samples": 183,
      "buckets": [
        {
          "gap_min_seconds": 0,
          "gap_max_seconds": 300,
          "hits": 72,
          "total": 75,
          "hit_rate": 0.96
        }
      ]
    }
  ]
}
```

- `window_minutes` — Aggregation window length in minutes (`5..60`), covering the current in-progress minute slot plus the preceding `window_minutes - 1` minute slots.
- `resolution_minutes` — Elapsed-time bucket width in minutes (`1..10`).
- `filters` — The conditions applied to the snapshot (`null` when not specified). `gap_seconds` is the requested value, and `gap_bucket_seconds` is the selected bucket as `[start, end]` in seconds. With `region=self`, `region` is the resolved region name.
- `caller_region` — The region of the connection that sent the request. It is returned regardless of the `region` filter.
- `evicted_samples` / `evicted_context_samples` — Number of observations inside `window_minutes` that were removed from the statistics in `series` / `context_series` because the server reached its limit on models or on aggregation keys across the 60 minutes. Filters do not change this value.
- **Minimum display sample count**: By default (`1` sample, configurable via `EMBERCLINE_MIN_SERIES_SAMPLES`), models with fewer than the threshold observations inside `window_minutes` are omitted from `available_models`, `available_regions`, `series`, `context_series`, `total_samples`, and `gap_hit_rate`.
- `gap_hit_rate` — Hit rate of the bucket selected by `gap_seconds`. `null` when `gap_seconds` is not specified or the bucket has no observations.
- `series[]` — Statistics by model and region. `total_samples`, `gap_hit_rate`, `available_models`, and `available_regions` are derived from these.
- `context_series[]` — Statistics by model and range of the previous total input token count (`context_tokens_band`). The `region` filter does not apply: the values cover all regions. The other filters apply as in `series`. Observations without a range are not included.
- `series[].buckets[]` / `context_series[].buckets[]`:
  - `gap_min_seconds` / `gap_max_seconds` — Elapsed seconds since the previous request covered by the bucket.
  - `hits` / `total` / `hit_rate` — Hit count, total count, and hit rate over the full `window_minutes`.

## Sending Observations

Use the methods in this section where the CLI cannot read the `agy` log files, such as a container that is separate from the machine running `agy`. They do not use the positions saved in `state.json`. If the `Stop` hook or the default mode also reads the log of the same response, that response is counted twice. If you install the CLI in such an environment, use `--no-hook`.

No account or API key is required. A recorded observation appears in `GET /api/v1/weather` and the Web view from the first one.

With `"dry_run": true` (`--test-send` in the CLI), the server returns how it interpreted the values without recording them. The examples below use this form.

### Observation Fields

Each observation accepts only the following keys. An unknown key or a value outside its range returns HTTP `400`.

| Key | Value |
|---|---|
| `model` | Required. After trimming and lowercasing, one trailing `-(minimal\|low\|medium\|high\|xhigh)` is removed. The rest must match `^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$` (2–64 characters) |
| `gap_seconds` | Required. Integer, `0..3600`. Seconds from the start of the previous request in the same conversation to the start of this request |
| `age_seconds` | Integer, `0..3600`. How many seconds before the request the response occurred. The server counts the observation in that minute. Default: `0` |
| `cache_hit` | Boolean. Whether more than half of the previous total input was read from the cache |
| `context_tokens_band` | Optional. The range of the total input token count of the previous response in the same conversation: `"0_32k"` (below 32,000), `"32k_128k"` (32,000 to below 128,000), `"128k_256k"` (128,000 to below 256,000), or `"256k_plus"` (256,000 or more) |
| `previous_total_input_tokens` | Integer of at least `4101`. Total input tokens of the previous response in the same conversation |
| `total_input_tokens` | Integer not less than `previous_total_input_tokens`. Total input tokens of this response |
| `cache_read_tokens` | Integer from `0` to `total_input_tokens`. Input tokens read from the cache |

Provide either `cache_hit` or all three token counts. With token counts, the server sets `cache_hit` to `true` when `cache_read_tokens` exceeds 50% of `previous_total_input_tokens` (exactly 50% is `false`), so the amount of new input in the turn does not affect the result.

An observation with `cache_hit` and no `context_tokens_band` is counted only in `series`. With token counts, the server determines the range from `previous_total_input_tokens` and counts the observation in both `series` and `context_series`. If you also provide `context_tokens_band`, a range that does not match returns HTTP `400`. The server does not store the token counts.

Both totals include cache reads and cache writes. For a response in an `agy` transcript, the total is `input_tokens + cache_read_tokens`.

`previous_total_input_tokens` must be at least `4101`. `agy` (Gemini 4) recomputes about 2,048 tokens at the end of the input on every turn even when the cache is active. When the previous total is 4,100 tokens or less, the cache-read count therefore does not exceed half of it, and the hit result cannot show whether the cache was still active.

The server determines the region from the continent code of the connection (`cf.continent`): `AS` (Asia) and `OC` (Oceania) become `APAC`, `NA` (North America) becomes `NAM`, `EU` (Europe) becomes `EUR`, and all others, including `AF` (Africa), `SA` (South America), and `AN` (Antarctica), become `OTHER`.

### Sending with the HTTP API

No installation is required.

**Minimal 3 fields:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observation":{"model":"gemini-4-neon","gap_seconds":420,"cache_hit":true}}'
```

**Token counts:**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observation":{"model":"gemini-4-neon","gap_seconds":420,"previous_total_input_tokens":6000,"total_input_tokens":6500,"cache_read_tokens":4800}}'
```

**Several observations (1–64 items in one request, 16 KiB body limit):**

```sh
curl -fsS -X POST "https://embercline.uyuris.dev/api/v1/observations" \
  -H "Content-Type: application/json" \
  -d '{"dry_run":true,"observations":[{"model":"gemini-4-neon","gap_seconds":120,"cache_hit":true},{"model":"gemini-4-neon","gap_seconds":600,"previous_total_input_tokens":5000,"total_input_tokens":9000,"cache_read_tokens":4000}]}'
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
      "region": "APAC",
      "gap_seconds": 420,
      "gap_bucket_seconds": [420, 480],
      "cache_hit": true,
      "context_tokens_band": null
    }
  ]
}
```

- `recorded` — `false` when `dry_run` is `true`; `true` when the observations were recorded.
- `interpreted[]` — One entry per observation, in request order: the normalized `model`, the `region` determined from the connection, `gap_seconds` with the 1-minute aggregation bucket it falls into (`gap_bucket_seconds`), the hit result (`cache_hit`), and the range of the previous total input token count (`context_tokens_band`, `null` if there is none).

**To start recording**, send your measured values without `"dry_run": true`. The response has the same fields with `"recorded": true`.

Include `"query": {}` (or query filters) at the top level to receive the current `snapshot` in the same response. `query` accepts the same 5 fields as `GET /api/v1/weather`: `resolution_minutes`, `window_minutes`, `model`, `region`, and `gap_seconds`. With `dry_run`, the snapshot does not include the values you sent.

### HTTP 400 Response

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

### Sending with `--record`

`--record` compares a response with the previous one of the same conversation and sends one observation per command. The CLI keeps the previous response of each conversation and calculates the elapsed time and the previous total input. To do the calculation and the exclusions yourself, use the [HTTP API](#sending-with-the-http-api).

While the `Stop` hook is registered, it stops with an error before sending or saving anything, because the hook sends the same responses. `--record --test-send` can still be used.

Save the time right before each API request, and run the command once after its response ends. If one turn makes several API requests, do this for each of them:

```sh
STARTED_AT=$(date +%s)
# Send the API request here and wait for the response to end
embercline --record --conversation "$CONVERSATION_ID" \
  --started-at "$STARTED_AT" --model "$MODEL" --total-input-tokens "$TOTAL_INPUT_TOKENS" --cache-read-tokens "$CACHE_READ_TOKENS" --detach
```

The next example only checks the evaluation, without recording. It prints `first_turn`, because it is the first response of that conversation:

```sh
embercline --record --conversation example --started-at "$(date +%s)" \
  --model gemini-4-neon --total-input-tokens 6500 --cache-read-tokens 4800 --test-send
```

- The command sends `model`, `gap_seconds`, `age_seconds`, `cache_hit`, and `context_tokens_band`. It does not send the token counts.
- Pass a different name for each conversation that runs in parallel. Neither the name nor its SHA-256 is sent to the server.
- `--started-at` is required and takes the start time of the request as integer Unix seconds. A time in the future or more than 3600 seconds ago is an error, and nothing is sent or saved.
- A response that cannot be measured is not sent. Without `--detach`, the command prints `{"skipped": true, "reason": "<reason>"}` and exits 0. The reasons are `first_turn` (no previous request started within 60 minutes before this one, or its send failed), `model_mismatch` (including an effort change), `input_tokens_decreased`, `input_too_short` (the previous total is 4,100 tokens or less), and `gap_out_of_range` (the previous request started later than this one).
- `--total-input-tokens` and `--cache-read-tokens` take the same values as `total_input_tokens` and `cache_read_tokens` in [Observation fields](#observation-fields).
- With `--test-send`, consecutive calls are evaluated in the same way without recording, and the saved responses of the same conversation without `--test-send` are not changed.

`--test-send` cannot be combined with `--detach`, because a detached send does not print the response. To check the result of a detached send, run `--status` and read `last_record`.

### Custom Hooks

`--record` applies the exclusions below except settings changes. If you send observations in another way, or your hook can detect settings changes, apply them yourself.

- **Exclude self-induced cache misses**: Skip the first turn of a conversation, turns immediately following a model or effort change, turns with settings changes, and turns where `total_input_tokens` is less than `previous_total_input_tokens`.
- **Exclude short conversations**: Skip turns whose previous total input is 4,100 tokens or less. This also applies when you send `cache_hit`, because the server cannot check the token count in that form.
- **Exclude out-of-range observations before sending**: Skip observations whose `gap_seconds` is outside `0..3600`, such as the first response after more than an hour away, and observations that are more than 3600 seconds old when sent (`age_seconds`). Advance the cursor past skipped observations so that they do not stay at the head of the queue.
- **Batch per turn or detach**: Send all steps from a turn in `{ "observations": [...] }` requests, or spawn the sender in a detached session (`--detach`) so hook exit does not interrupt HTTP requests. Split the queue into requests of up to 64 items and 16 KiB each.
- **Advance cursors after HTTP `2xx`**: Each time a request receives an HTTP `2xx` response, advance your local log cursor past the items in that request.
- **Resend unchanged only after temporary failures**: Resend the same request after HTTP `429`, HTTP `5xx`, or a network error. After HTTP `400`, the same request is rejected again: remove the items listed in `errors[].index`, or stop sending.
- **Set a `User-Agent`**: Send a `User-Agent` that identifies your client (e.g. `my-harness/1.0`). On servers hosted on Cloudflare, Browser Integrity Check can reject the default value of some HTTP libraries, such as Python's `urllib`, with HTTP `403`. The bundled CLI sends the fixed value `embercline-client`.

## Endpoints

- `GET /api/v1/health` — Returns `200 {"ok":true,"service":"embercline"}`.
- `POST /api/v1/observations` — Requires `Content-Type: application/json` (16 KiB body limit; returns `415` for non-JSON `Content-Type` and `403` for cross-origin browser headers). Accepts `{ observation, query?, dry_run? }` or `{ observations: [1..64], query?, dry_run? }` and returns `{ accepted, recorded, accepted_count, normalized_model, normalized_models, region, interpreted }` (plus `snapshot` when `query` is provided). `dry_run: true` returns `recorded: false` without recording. Invalid requests return HTTP `400` with `{ error, message, errors: [{ index, field, reason }] }`. The per-client rate limit applies to both forms. Requests that record observations are limited to 300 per 60 minutes for each client address. Above a limit, the server returns HTTP `429` with `Retry-After`, the number of seconds to wait before resending.
- `GET /api/v1/weather` — Returns `WeatherSnapshot` (`?resolution_minutes=1..10&window_minutes=5..60&model=...&region=APAC|NAM|EUR|OTHER|self&gap_seconds=0..3600`, 20-second cache; returns HTTP `429` with `Retry-After` when per-client rate limits are reached).
- `OPTIONS /api/v1/{health,observations,weather}` — Returns `204` with read CORS headers (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`).
- All `/api/*` responses include `X-Embercline-Client-Version`, the version of the CLI that the server distributes.
