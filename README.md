# Embercline

[日本語](README.ja.md)

Embercline shows how often the prompt cache of `agy` (Antigravity CLI) was still active after a given idle time. It aggregates observations from the last 60 minutes by elapsed time since the previous request and by model, broken down by region and by the context size of the previous turn.

Web view: [https://embercline.uyuris.dev](https://embercline.uyuris.dev)

`agy` uses an implicit prompt cache managed by the provider. Its retention varies with server load, and the provider does not expose a real-time retention metric. Before you resume a long conversation after stepping away, check the region and context size heatmaps of your model in the Web view to decide whether to continue it or to summarize it and start a new session.

You can read the Web view without installing anything. Installing the CLI registers a hook that sends observations from your `agy` conversations. The next two sections describe what it sends and what it writes to your machine.

## Data Sent and Retention

At the end of each `agy` turn, the hook sends these 5 fields for each response:

| Field | Content |
|---|---|
| `model` | Model name |
| `gap_seconds` | Seconds from the start of the previous request in the same conversation to the start of this request |
| `age_seconds` | Seconds from the response to the time of sending |
| `cache_hit` | Whether more than half of the previous total input was read from the cache |
| `context_tokens_band` | The range that the previous total input token count falls into (4 levels) |

- **Not sent**: prompt text, token counts, file paths, conversation IDs, user identifiers, and the hash of local settings.
- **Region**: The server maps the continent of the connection to one of 4 regions (`APAC`, `NAM`, `EUR`, `OTHER`) and does not store IP addresses.
- **Retention**: The server keeps observations for 60 minutes. Older ones are excluded from reads and overwritten.

Responses that cannot be used to measure the cache, such as the first response of a conversation, are not sent. See [Responses that are not sent](docs/cli.md#responses-that-are-not-sent).

## Files Written to Your Machine

1. `~/.local/share/embercline/{filter.mjs,embercline-hook.mjs,install.sh}` (`EMBERCLINE_INSTALL_DIR`) — CLI scripts and a copy of the installer used to uninstall
2. `~/.local/bin/embercline` — a symbolic link to `embercline-hook.mjs`. It is not created when `EMBERCLINE_INSTALL_DIR` selects another directory. If a different file or link with this name already exists, the installer stops without changing any files.
3. `~/.config/embercline/config.json` (`EMBERCLINE_CONFIG_FILE`, mode `0600`) — server URL configuration
4. `~/.gemini/config/hooks.json` (`AGY_HOOKS_FILE`) — registers `hooks.embercline`, a `Stop` hook that runs the CLI in the background at the end of each `agy` turn. Other hooks are kept. With `--no-hook`, it is not registered. See [Registered hook command](docs/cli.md#registered-hook-command).
5. `~/.local/state/embercline/state.json` (`EMBERCLINE_STATE_FILE`, mode `0600`) — stores the installation time, per-conversation cursors, the local settings hash, and the result of the last send. Responses from before the installation time are not sent. Registering the `Stop` hook when it is not registered moves the installation time to that moment.
6. `~/.local/state/embercline/record-status.json` (same directory as `state.json`, mode `0600`) — the result of the last `--record` send, written when you use `--record`. It does not contain the model name, elapsed time, token counts, or hit result.
7. `~/.local/state/embercline/record-conversations.json` (same directory as `state.json`, mode `0600`) — the previous response of each conversation, written when you use `--record`. It contains the SHA-256 of the conversation name, the time its request started, the model name, and the total input token count. Entries older than 60 minutes are removed on the next write.

To use other locations, set the environment variables shown in parentheses to absolute paths. If a value does not start with `/`, the installer stops without changing any files.

## Install

Requires a POSIX environment (macOS, Linux, etc.) and Node.js 22+. Native Windows is not supported. Choose one of the following.

In the examples in this document, `embercline` is `~/.local/bin/embercline`. If `~/.local/bin` is not in your `PATH`, or you set `EMBERCLINE_INSTALL_DIR` to another directory, run `node <install directory>/embercline-hook.mjs` instead of `embercline`.

**Clone a release tag and inspect the code first:**

```sh
git clone --branch v0.2.0 --depth 1 https://github.com/uyuris/embercline.git
cd embercline
sh client/install.sh --url "https://embercline.uyuris.dev"
```

`sh client/install.sh --help` prints the options and target paths without installing.

**Run the hosted script:**

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev"
```

**View the data before enabling automatic sending:**

1. Install without registering the `Stop` hook:

```sh
curl -fsSL "https://embercline.uyuris.dev/install.sh" | sh -s -- --url "https://embercline.uyuris.dev" --no-hook
```

2. Run a few turns in `agy`, then print the request bodies that would be sent. This makes no network requests and does not write files. The output is described in [Preview of the data to be sent](docs/cli.md#preview-of-the-data-to-be-sent).

```sh
embercline --dry-run
```

3. Register the `Stop` hook:

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev"
```

When installation finishes, the installer prints the destination URL, the fields that are sent and not sent, and the commands for uninstalling and checking delivery.

## Check Delivery

After an `agy` turn ends, print the local delivery status. This makes no network requests and does not write files:

```sh
embercline --status
```

If `last_send.result` is `ok`, the last send was accepted. `recent.pending_observations` is the number of observations not yet sent. All fields are described in [Delivery status](docs/cli.md#delivery-status).

## Pause, Update, and Uninstall

**Pause automatic sending.** This removes only the `hooks.embercline` entry and keeps the CLI and its settings. To resume, run the same command without `--no-hook`. Responses from while it was paused are not sent after you resume:

```sh
sh ~/.local/share/embercline/install.sh --url "https://embercline.uyuris.dev" --no-hook
```

**Update.** Run the install command again. If automatic sending is paused, add `--no-hook`. See [Updating](docs/cli.md#updating).

**Uninstall.** This makes no network requests. It removes the files listed above and only the `hooks.embercline` entry in `hooks.json`:

```sh
sh ~/.local/share/embercline/install.sh --uninstall
```

Or remove manually: delete `~/.local/share/embercline`, `~/.local/bin/embercline`, `~/.config/embercline/config.json`, `~/.local/state/embercline`, and the `hooks.embercline` key from `~/.gemini/config/hooks.json`.

## Documentation

- [CLI details](docs/cli.md) — the registered hook, responses that are not sent, status and preview output, and updating
- [Harnesses and HTTP API](docs/harnesses-and-api.md) — fetching the statistics as JSON from scripts, and sending observations from environments where the CLI cannot read the `agy` logs
- [Self-hosting and local development](docs/self-hosting.md)

## Issues and Pull Requests

This repository is a one-way public source mirror.

- **Pull Requests**: Because this is a one-way mirror, Pull Requests are not accepted. You are free to fork and modify this project under the terms of the MIT License.
- **Issues**: Issues are open for bug reports and feedback, which are read as reference. Individual replies and fixes are not guaranteed.

## License

[MIT License](LICENSE)
