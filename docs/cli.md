# CLI Details

[日本語](cli.ja.md) | [README](../README.md)

Details of the CLI placed by `install.sh`. The data it sends, the files it writes, and the steps to install and uninstall are in the [README](../README.md).

## Registered Hook Command

The installer registers this command as the `Stop` hook `hooks.embercline` in `hooks.json`:

```text
PATH="$PATH":'<node directory>':'<resolved node directory>' node '.../embercline-hook.mjs' --hook
```

- When a turn ends, the hook sends the unsent observations of all conversations from the last 60 minutes in the background.
- `<node directory>` is the directory in `PATH` where `node` was found during installation, and `<resolved node directory>` is the directory of the actual `node` file after symbolic links are resolved. If they are the same, only one is written. If one of them is removed later, the `node` in the other is used.
- These directories are added to the end of `PATH`, so the hook also runs under `cron` or `launchd`, where `PATH` may not include `node`. A `node` already in `PATH` is used first.
- If `hooks.json` is a symbolic link, the installer updates the file it points to and keeps the link and the file's permissions.
- The registered command contains the local absolute paths of the installed script and the `node` directories. Check the diff if you manage this file in a public repository such as dotfiles.

With `--no-hook`, the installer places the CLI scripts, `config.json`, and `state.json` without registering the hook. If `hooks.embercline` is already registered, only that entry is removed. `stop_hook_registered` in the `--status` output shows whether the hook is registered.

While the hook is not registered, running the CLI without a mode flag still sends unsent observations. Pausing changes `hooks.json`, so responses that are unsent at that point are excluded (see condition 5 below).

Responses from before the hook is registered are not sent after it is registered (condition 10). In a conversation for which you ran the CLI this way before registering the hook, the first response after the registration is also excluded, because `hooks.json` has changed (condition 5).

## Responses That Are Not Sent

The CLI reads `transcript.jsonl` files backward from the end to the position it last processed, or to 60 minutes ago if there is none (up to 8 MiB per run). It does not send the following responses:

1. The first response of a conversation (`first_turn`)
2. The first response after a change of model, including its effort suffix
3. The first response after `<USER_SETTINGS_CHANGE>`
4. Responses whose total input tokens (`input_tokens + cache_read_tokens` in the transcript) decreased or are not positive
5. All unsent responses, when the contents of any of these 4 settings files changed since the last run: `.gemini/antigravity-cli/settings.json`, `.gemini/config/config.json`, `.gemini/config/hooks.json`, and `.gemini/config/mcp_config.json`. The comparison uses a local SHA-256 hash. When `.gemini/antigravity-cli/settings.json` is a JSON object, its top-level `showFeedbackSurvey`, `title`, and `trustedWorkspaces`, its key order, and its whitespace are not compared.
6. Responses older than 60 minutes, or with an abnormal future timestamp
7. Responses whose elapsed time from the previous request is outside `0..3600` seconds
8. Responses whose model name does not match the format in [Observation fields](harnesses-and-api.md#observation-fields)
9. Responses whose preceding response cannot be confirmed because of an invalid row or the read limit
10. Responses from before the installation time recorded in `state.json` (`before_install`). Registering the `Stop` hook when it is not registered moves the installation time to that moment
11. Responses whose preceding total input is 4,100 tokens or less (`input_too_short`). The reason is described in [Observation fields](harnesses-and-api.md#observation-fields).

## Delivery Status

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

- `client_version` — The version of the installed CLI, the same value that `--version` prints.
- `last_send` — The last send attempt (`null` if none). `result` is `ok`, `http_error`, or `network_error`; `ok_epoch` is the time of the last successful send and is kept after a later failure; `sent` lists the observations accepted in that run by model and 1-minute elapsed-time bucket: `gap_bucket_seconds` is the `[start, end]` of the bucket in seconds, `hits` is the number of cache hits, and `total` is the number of observations. The buckets are the same as in the Web view and the API at a resolution of 1 minute. `sent` is `[]` when nothing was accepted. `server_version` is the version of the CLI that the server distributes, taken from the last response that included it (`null` if none); a later failure does not clear it.
- `last_record` — The last `--record` send, including `--detach` (`null` if none), with 5 fields: `result`, `http_status`, `attempted_epoch`, and `ok_epoch` as in `last_send`, and `sent_count`, which is `1` when the observation was accepted and `0` otherwise. `result` is `skipped` when `--record` did not send the turn. `--test-send` is not included.
- `recent` — Counts over transcripts updated within the last 60 minutes. `sent_steps` is the number of steps up to the saved cursor that were not excluded, `pending_observations` is the number not yet sent, and `excluded_steps` counts excluded steps by reason. The first response of a conversation has no previous request to measure from, so it is counted as `first_turn` and not sent.

`--version` prints only the version of the installed CLI, without network or state access.

## Preview of the Data to Be Sent

Without a path, `--dry-run` prints the observations that the bundled CLI would send if you ran it without a mode flag, without network requests or file writes:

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

- `batches` — The request bodies in sending order, up to 64 observations each (`[]` if nothing is pending).
- `evaluated_at` — The time (Unix epoch seconds) used to calculate `age_seconds`. When the observations are sent, `age_seconds` is recalculated from the time of sending.
- `pending_observations` and `excluded_steps` — The number of observations in `batches`, and the number of excluded steps by reason among the steps not yet processed.
- `endpoint_url` — The destination (`null` if not configured).

With a path, `--dry-run` prints how each response in that transcript is evaluated. This output is for local diagnosis and includes the conversation ID. `--help` prints all modes and options without network or state access:

```sh
embercline --dry-run /path/to/transcript.jsonl
embercline --help
```

## Proxy

When the environment variables `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY` (or their lowercase forms) are set, the CLI uses them for all requests, both sending and fetching. Using a proxy requires Node.js 22.21.0 or later in the 22 series, or 24.0.0 or later.

## Updating

Run the install command again:

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

If you installed from a clone, run `sh client/install.sh --url "https://embercline.uyuris.dev"` in the updated clone instead. A valid `state.json` is kept as is, so observations that were already sent are not sent again. A `state.json` whose contents are invalid or in a different format is recreated with the current time as the installation time, and the installer prints a line saying so.

When the installed CLI and the server have different versions, running the CLI without a mode flag, with `--read-only`, or with `--record` prints one line to `stderr` with both versions and the update command. `--status` prints the same line, without network access, when the `server_version` saved by the last send differs from the installed version. The command uses the server URL saved in `config.json`, and includes `--no-hook` if automatic sending is paused. The `Stop` hook, `--send`, and `--record --detach` do not print this line, so if you only use automatic sending, run `--status` to check for a different version. The CLI compares the versions locally and does not send its own version to the server. Its `User-Agent` is always `embercline-client`, with no version, OS, or runtime information.
