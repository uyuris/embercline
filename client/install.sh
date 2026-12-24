#!/bin/sh
set -eu

# Set to 1 in the copy placed in EMBERCLINE_INSTALL_DIR, so that its --uninstall
# removes the directory it was installed to.
INSTALLED_COPY=0

usage() {
  cat <<'EOF'
Usage:
  sh client/install.sh --url <EMBERCLINE_URL> [--no-hook]
  sh client/install.sh --uninstall
  curl -fsSL "<EMBERCLINE_URL>/install.sh" | sh -s -- --url "<EMBERCLINE_URL>" [--no-hook]

What it does:
  Registers an agy Stop hook that sends unsent prompt-cache observations from
  the last 60 minutes to <EMBERCLINE_URL> after each turn ends (not
  registered with --no-hook).
  Fields sent: model, route, gap_seconds, age_seconds, cache_hit, read_ratio_band.
  Not sent: prompt text, file paths, conversation IDs.
  Check delivery: node ~/.local/share/embercline/embercline-hook.mjs --status

Check the data before sending any:
  1. Install with --no-hook
  2. Print the observations that would be sent (no network requests, no file writes):
     node ~/.local/share/embercline/embercline-hook.mjs --dry-run
  3. Register the Stop hook to start sending:
     sh ~/.local/share/embercline/install.sh --url <EMBERCLINE_URL>

Options:
  --url <url>   Server base URL (or set EMBERCLINE_URL)
  --no-hook     Install scripts, config.json, and state.json without the Stop hook; if hooks.embercline is already registered,
                remove only that entry. Run again without --no-hook to resume automatic sending
  --uninstall   Remove installed scripts, config, state, last --record result, --record conversations, and hooks.embercline (does not require --url)
  -h, --help    Show this help and exit 0

Paths:
  1. ~/.local/share/embercline/{filter.mjs,embercline-hook.mjs,install.sh}  (EMBERCLINE_INSTALL_DIR)
  2. ~/.config/embercline/config.json                                       (EMBERCLINE_CONFIG_FILE)
  3. ~/.gemini/config/hooks.json                                            (AGY_HOOKS_FILE, hooks.embercline is removed with --no-hook)
  4. ~/.local/state/embercline/state.json                                   (EMBERCLINE_STATE_FILE, kept if valid)
  5. ~/.local/state/embercline/record-status.json                           (same directory as state.json, written by --record, kept if valid)
  6. ~/.local/state/embercline/record-conversations.json                    (same directory as state.json, written by --record --conversation)

Uninstall:
  sh ~/.local/share/embercline/install.sh --uninstall
  (or remove the 6 paths and hooks.embercline in hooks.json manually)

Environment overrides:
  EMBERCLINE_URL, EMBERCLINE_INSTALL_DIR, EMBERCLINE_CONFIG_FILE,
  EMBERCLINE_STATE_FILE, AGY_HOOKS_FILE, EMBERCLINE_RAW_BASE
  The _DIR and _FILE variables take absolute paths (starting with /).
EOF
}

URL="${EMBERCLINE_URL:-}"
NO_HOOK=0
UNINSTALL=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --url)
      if [ "$#" -lt 2 ]; then
        echo "embercline-install: missing value for --url" >&2
        usage >&2
        exit 1
      fi
      URL="$2"
      shift 2
      ;;
    --url=*)
      URL="${1#--url=}"
      shift 1
      ;;
    --no-hook)
      NO_HOOK=1
      shift 1
      ;;
    --uninstall)
      UNINSTALL=1
      shift 1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "embercline-install: unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

script_dir() {
  if [ -n "${0:-}" ] && [ -f "$0" ]; then
    (CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
  fi
}

require_absolute_path() {
  case "$2" in
    ''|/*)
      return
      ;;
    *[!A-Za-z0-9._/~-]*)
      # Control characters are replaced before the value reaches the terminal
      set -- "$1" "$(printf '%s' "$2" | LC_ALL=C tr '\001-\037\177' '[?*]')"
      ;;
  esac
  printf 'embercline-install: %s must be an absolute path (starting with /): %s\n' "$1" "$2" >&2
  exit 1
}

# The hook and the printed commands use these paths later, from other working directories
require_absolute_overrides() {
  require_absolute_path EMBERCLINE_INSTALL_DIR "${EMBERCLINE_INSTALL_DIR:-}"
  require_absolute_path EMBERCLINE_CONFIG_FILE "${EMBERCLINE_CONFIG_FILE:-}"
  require_absolute_path EMBERCLINE_STATE_FILE "${EMBERCLINE_STATE_FILE:-}"
  require_absolute_path AGY_HOOKS_FILE "${AGY_HOOKS_FILE:-}"
}

# Removes only hooks.embercline and prints "removed"; prints nothing when it is not registered.
# $1 is shown when the hooks file cannot be used.
remove_hook() {
  if [ ! -e "$HOOKS_FILE" ]; then
    return
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "embercline-install: node is required to remove hooks.embercline from $HOOKS_FILE" >&2
    exit 1
  fi
  EMBERCLINE_HOOKS_FILE="$HOOKS_FILE" EMBERCLINE_REMOVE_FAILURE="$1" node -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const hooksFile = process.env.EMBERCLINE_HOOKS_FILE;
function fail(problem) {
  process.stderr.write(`embercline-install: ${problem}: ${hooksFile}\n`);
  process.stderr.write(`embercline-install: ${process.env.EMBERCLINE_REMOVE_FAILURE}\n`);
  process.exit(1);
}
let raw;
try {
  raw = fs.readFileSync(hooksFile, "utf8");
} catch (err) {
  fail(`cannot read the hooks file (${err.code})`);
}
if (raw.trim().length === 0) {
  process.exit(0);
}
let parsed;
try {
  parsed = JSON.parse(raw);
} catch {
  fail("hooks file is not valid JSON");
}
if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
  fail("hooks file is not a JSON object");
}
if (!Object.prototype.hasOwnProperty.call(parsed, "embercline")) {
  process.exit(0);
}
delete parsed.embercline;
const tmpPath = `${hooksFile}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
try {
  fs.writeFileSync(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, hooksFile);
} catch (err) {
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {
    // ignore cleanup error
  }
  throw err;
}
process.stdout.write("removed\n");
'
}

if [ "$UNINSTALL" -eq 1 ]; then
  if [ "$INSTALLED_COPY" -eq 1 ] && [ -z "${EMBERCLINE_INSTALL_DIR:-}" ]; then
    EMBERCLINE_INSTALL_DIR="$(script_dir)"
  fi
  if [ -z "${EMBERCLINE_INSTALL_DIR:-}" ] || [ -z "${EMBERCLINE_CONFIG_FILE:-}" ] || [ -z "${EMBERCLINE_STATE_FILE:-}" ] || [ -z "${AGY_HOOKS_FILE:-}" ]; then
    if [ -z "${HOME:-}" ]; then
      echo "embercline-install: HOME is not set" >&2
      exit 1
    fi
  fi

  INSTALL_DIR="${EMBERCLINE_INSTALL_DIR:-$HOME/.local/share/embercline}"
  CONFIG_FILE="${EMBERCLINE_CONFIG_FILE:-$HOME/.config/embercline/config.json}"
  STATE_FILE="${EMBERCLINE_STATE_FILE:-$HOME/.local/state/embercline/state.json}"
  HOOKS_FILE="${AGY_HOOKS_FILE:-$HOME/.gemini/config/hooks.json}"
  require_absolute_overrides

  # Done first so that an invalid hooks file stops the uninstall before anything is removed.
  remove_hook "nothing was removed; fix the file and run the uninstall again" >/dev/null

  # Interrupted runs leave temporary files named <file>.<PID>.<16 hex digits>.tmp.
  # Left unquoted below so that only this part is a pattern; the paths stay literal.
  HEX4='[0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
  TMP_SUFFIX="[0-9]*.$HEX4$HEX4$HEX4$HEX4.tmp"

  rm -f "$INSTALL_DIR/filter.mjs" "$INSTALL_DIR/filter.mjs."$TMP_SUFFIX \
    "$INSTALL_DIR/embercline-hook.mjs" "$INSTALL_DIR/embercline-hook.mjs."$TMP_SUFFIX

  rm -f "$CONFIG_FILE" "$CONFIG_FILE."$TMP_SUFFIX
  rmdir "$(dirname -- "$CONFIG_FILE")" 2>/dev/null || true

  STATE_DIR="$(dirname -- "$STATE_FILE")"
  STATE_TMP="${STATE_DIR%/}/.${STATE_FILE##*/}"
  RECORD_STATUS_FILE="${STATE_DIR%/}/record-status.json"
  RECORD_CONVERSATIONS_FILE="${STATE_DIR%/}/record-conversations.json"
  RECORD_CONVERSATIONS_TMP="${STATE_DIR%/}/.record-conversations.json"
  rm -f "$STATE_FILE" "$STATE_TMP."$TMP_SUFFIX \
    "${STATE_FILE}.lock" "$STATE_TMP.lock."$TMP_SUFFIX
  rm -f "$RECORD_STATUS_FILE" "${STATE_DIR%/}/.record-status.json."$TMP_SUFFIX
  rm -f "$RECORD_CONVERSATIONS_FILE" "$RECORD_CONVERSATIONS_TMP."$TMP_SUFFIX \
    "$RECORD_CONVERSATIONS_FILE.lock" "$RECORD_CONVERSATIONS_TMP.lock."$TMP_SUFFIX
  rmdir "$STATE_DIR" 2>/dev/null || true

  # Removed last so that a failure above leaves the local uninstaller in place.
  rm -f "$INSTALL_DIR/install.sh" "$INSTALL_DIR/install.sh."$TMP_SUFFIX \
    "$INSTALL_DIR/install.sh."$TMP_SUFFIX.marked
  rmdir "$INSTALL_DIR" 2>/dev/null || true

  echo "embercline-install: removed client scripts from $INSTALL_DIR"
  echo "embercline-install: removed config $CONFIG_FILE"
  echo "embercline-install: removed state $STATE_FILE"
  echo "embercline-install: removed last --record result $RECORD_STATUS_FILE (if present)"
  echo "embercline-install: removed --record conversations $RECORD_CONVERSATIONS_FILE (if present)"
  echo "embercline-install: removed hooks.embercline from $HOOKS_FILE (if present)"
  exit 0
fi

if [ -z "$URL" ]; then
  echo "embercline-install: EMBERCLINE_URL is required (pass --url <URL> or set EMBERCLINE_URL)" >&2
  exit 1
fi

case "$URL" in
  https://*|http://127.0.0.1|http://127.0.0.1[:/]*|http://localhost|http://localhost[:/]*|http://\[::1\]|http://\[::1\][:/]*)
    ;;
  http://*)
    echo "embercline-install: URL must use https:// for non-loopback host: $URL" >&2
    exit 1
    ;;
  *)
    echo "embercline-install: URL must use https:// (or http:// for loopback): $URL" >&2
    exit 1
    ;;
esac

if [ -n "${EMBERCLINE_RAW_BASE:-}" ]; then
  case "$EMBERCLINE_RAW_BASE" in
    https://*|http://127.0.0.1|http://127.0.0.1[:/]*|http://localhost|http://localhost[:/]*|http://\[::1\]|http://\[::1\][:/]*)
      ;;
    http://*)
      echo "embercline-install: EMBERCLINE_RAW_BASE must use https:// for non-loopback host: $EMBERCLINE_RAW_BASE" >&2
      exit 1
      ;;
    *)
      echo "embercline-install: EMBERCLINE_RAW_BASE must use https:// (or http:// for loopback): $EMBERCLINE_RAW_BASE" >&2
      exit 1
      ;;
  esac
fi

if ! command -v node >/dev/null 2>&1; then
  echo "embercline-install: node (>= 22) is required but not found in PATH" >&2
  exit 1
fi

if [ -z "${HOME:-}" ]; then
  echo "embercline-install: HOME is not set" >&2
  exit 1
fi

INSTALL_DIR="${EMBERCLINE_INSTALL_DIR:-$HOME/.local/share/embercline}"
CONFIG_FILE="${EMBERCLINE_CONFIG_FILE:-$HOME/.config/embercline/config.json}"
STATE_FILE="${EMBERCLINE_STATE_FILE:-$HOME/.local/state/embercline/state.json}"
HOOKS_FILE="${AGY_HOOKS_FILE:-$HOME/.gemini/config/hooks.json}"
require_absolute_overrides

VALIDATED="$(EMBERCLINE_CFG_URL="$URL" \
EMBERCLINE_CHK_RAW_BASE="${EMBERCLINE_RAW_BASE:-}" \
EMBERCLINE_CHK_INSTALL_DIR="$INSTALL_DIR" \
EMBERCLINE_CHK_CONFIG_FILE="$CONFIG_FILE" \
EMBERCLINE_CHK_STATE_FILE="$STATE_FILE" \
EMBERCLINE_CHK_HOOKS_FILE="$HOOKS_FILE" \
node -e '
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  process.stderr.write(`embercline-install: Node.js >= 22 is required (found v${process.versions.node})\n`);
  process.exit(1);
}
const controlRe = /[\x00-\x1f\x7f]/;
for (const [label, value] of [
  ["EMBERCLINE_INSTALL_DIR", process.env.EMBERCLINE_CHK_INSTALL_DIR],
  ["EMBERCLINE_CONFIG_FILE", process.env.EMBERCLINE_CHK_CONFIG_FILE],
  ["EMBERCLINE_STATE_FILE", process.env.EMBERCLINE_CHK_STATE_FILE],
  ["AGY_HOOKS_FILE", process.env.EMBERCLINE_CHK_HOOKS_FILE],
]) {
  if (!value || controlRe.test(value)) {
    process.stderr.write(`embercline-install: ${label} contains disallowed control characters or is empty\n`);
    process.exit(1);
  }
}
function validateUrl(raw, label) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    process.stderr.write(`embercline-install: invalid ${label}: ${raw}\n`);
    process.exit(1);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    process.stderr.write(`embercline-install: ${label} must use https:// (or http:// for loopback): ${raw}\n`);
    process.exit(1);
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  const isLoopback =
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "[::1]" ||
    host === "::1";
  if (u.protocol === "http:" && !isLoopback) {
    process.stderr.write(`embercline-install: ${label} must use https:// for non-loopback host (${host}): ${raw}\n`);
    process.exit(1);
  }
  const isReserved =
    host === "example.com" ||
    host === "example.net" ||
    host === "example.org" ||
    host.endsWith(".example.com") ||
    host.endsWith(".example.net") ||
    host.endsWith(".example.org") ||
    host === "example" ||
    host.endsWith(".example") ||
    host === "invalid" ||
    host.endsWith(".invalid");
  if (isReserved) {
    process.stderr.write(`embercline-install: ${label} uses a reserved RFC 2606 example/invalid host (${host})\n`);
    process.exit(1);
  }
  return u;
}
const u = validateUrl(process.env.EMBERCLINE_CFG_URL, "URL");
const rawBase = process.env.EMBERCLINE_CHK_RAW_BASE;
const resolvedRawBase = rawBase
  ? validateUrl(rawBase, "EMBERCLINE_RAW_BASE").toString().replace(/\/+$/, "")
  : `${u.origin}/client`;
const installerUrl = rawBase
  ? `${resolvedRawBase}/install.sh`
  : `${u.origin}/install.sh`;
const endpointUrl = u.toString().replace(/\/+$/, "");
const fs = require("node:fs");
const hooksFile = process.env.EMBERCLINE_CHK_HOOKS_FILE;
if (fs.existsSync(hooksFile)) {
  let problem = null;
  try {
    const raw = fs.readFileSync(hooksFile, "utf8");
    const hooks = raw.trim().length === 0 ? {} : JSON.parse(raw);
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
      problem = "hooks file is not a JSON object";
    }
  } catch (err) {
    problem = err instanceof SyntaxError
      ? "hooks file is not valid JSON"
      : `cannot read the hooks file (${err.code})`;
  }
  if (problem !== null) {
    process.stderr.write(`embercline-install: ${problem}: ${hooksFile}\n`);
    process.stderr.write("embercline-install: nothing was changed; fix the file and run the install again\n");
    process.exit(1);
  }
}
function shellSingleQuote(value) {
  return `\x27${value.replace(/\x27/g, "\x27\\\x27\x27")}\x27`;
}
const installDir = process.env.EMBERCLINE_CHK_INSTALL_DIR;
// Repeats the path overrides of this install, so that a printed or registered command uses the same files
function withOverrides(names, command) {
  return [
    ...names
      .filter((name) => process.env[name])
      .map((name) => `${name}=${shellSingleQuote(process.env[name])}`),
    command,
  ].join(" ");
}
const rand = require("node:crypto").randomBytes(8).toString("hex");
process.stdout.write([
  resolvedRawBase,
  rand,
  installerUrl,
  endpointUrl,
  withOverrides(
    ["EMBERCLINE_INSTALL_DIR", "EMBERCLINE_CONFIG_FILE", "EMBERCLINE_STATE_FILE", "AGY_HOOKS_FILE"],
    `sh ${shellSingleQuote(`${installDir}/install.sh`)} --uninstall`,
  ),
  withOverrides(
    ["EMBERCLINE_CONFIG_FILE", "EMBERCLINE_STATE_FILE", "AGY_HOOKS_FILE"],
    `node ${shellSingleQuote(`${installDir}/embercline-hook.mjs`)} --status`,
  ),
  withOverrides(
    ["EMBERCLINE_CONFIG_FILE", "EMBERCLINE_STATE_FILE"],
    `node ${shellSingleQuote(`${installDir}/embercline-hook.mjs`)} --dry-run`,
  ),
  withOverrides(
    ["EMBERCLINE_INSTALL_DIR", "EMBERCLINE_CONFIG_FILE", "EMBERCLINE_STATE_FILE", "AGY_HOOKS_FILE"],
    `sh ${shellSingleQuote(`${installDir}/install.sh`)} --url ${shellSingleQuote(endpointUrl)}`,
  ),
  withOverrides(
    ["EMBERCLINE_CONFIG_FILE", "EMBERCLINE_STATE_FILE"],
    `node ${shellSingleQuote(`${installDir}/embercline-hook.mjs`)} --hook`,
  ),
].join("\n"));
')"

{
  IFS= read -r RAW_BASE
  IFS= read -r INSTALL_RAND
  IFS= read -r INSTALLER_URL
  IFS= read -r ENDPOINT_URL
  IFS= read -r UNINSTALL_CMD
  IFS= read -r STATUS_CMD
  IFS= read -r PREVIEW_CMD
  IFS= read -r REGISTER_CMD
  IFS= read -r HOOK_CMD
} <<EOF
$VALIDATED
EOF

(umask 077 && mkdir -p "$INSTALL_DIR")

install_file_atomic() {
  mode_kind="$1"
  src_or_url="$2"
  dest="$3"
  file_mode="$4"
  tmp="${dest}.${$}.${INSTALL_RAND}.tmp"
  if [ "$mode_kind" = "copy" ]; then
    if ! (umask 077 && cp "$src_or_url" "$tmp"); then
      rm -f "$tmp"
      echo "embercline-install: failed to copy $src_or_url" >&2
      exit 1
    fi
  else
    case "$src_or_url" in
      https://*)
        if ! (umask 077 && curl -fsSL --proto =https --proto-redir =https "$src_or_url" -o "$tmp"); then
          rm -f "$tmp"
          echo "embercline-install: failed to download $src_or_url" >&2
          exit 1
        fi
        ;;
      *)
        if ! (umask 077 && curl -fsSL --proto =http --max-redirs 0 "$src_or_url" -o "$tmp"); then
          rm -f "$tmp"
          echo "embercline-install: failed to download $src_or_url" >&2
          exit 1
        fi
        ;;
    esac
  fi
  if [ ! -s "$tmp" ]; then
    rm -f "$tmp"
    echo "embercline-install: fetched file is empty: $src_or_url" >&2
    exit 1
  fi
  if [ "$dest" = "$INSTALL_DIR/install.sh" ]; then
    if ! (umask 077 && awk '
      /^INSTALLED_COPY=[01]$/ { $0 = "INSTALLED_COPY=1"; found = 1 }
      { print }
      END { exit !found }
    ' "$tmp" >"$tmp.marked"); then
      rm -f "$tmp" "$tmp.marked"
      echo "embercline-install: not an embercline install script: $src_or_url" >&2
      exit 1
    fi
    mv "$tmp.marked" "$tmp"
  fi
  chmod "$file_mode" "$tmp"
  mv "$tmp" "$dest"
}

SCRIPT_DIR="$(script_dir)"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/filter.mjs" ] && [ -f "$SCRIPT_DIR/embercline-hook.mjs" ] && [ -f "$SCRIPT_DIR/install.sh" ]; then
  install_file_atomic copy "$SCRIPT_DIR/filter.mjs" "$INSTALL_DIR/filter.mjs" 600
  install_file_atomic copy "$SCRIPT_DIR/embercline-hook.mjs" "$INSTALL_DIR/embercline-hook.mjs" 755
  install_file_atomic copy "$SCRIPT_DIR/install.sh" "$INSTALL_DIR/install.sh" 755
else
  if ! command -v curl >/dev/null 2>&1; then
    echo "embercline-install: curl is required to download client files from $RAW_BASE" >&2
    exit 1
  fi
  install_file_atomic curl "$RAW_BASE/filter.mjs" "$INSTALL_DIR/filter.mjs" 600
  install_file_atomic curl "$RAW_BASE/embercline-hook.mjs" "$INSTALL_DIR/embercline-hook.mjs" 755
  install_file_atomic curl "$INSTALLER_URL" "$INSTALL_DIR/install.sh" 755
fi

PREPARED="$(EMBERCLINE_CFG_FILE="$CONFIG_FILE" \
EMBERCLINE_CFG_URL="$URL" \
EMBERCLINE_CFG_STATE_FILE="$STATE_FILE" \
EMBERCLINE_HOOKS_FILE="$HOOKS_FILE" \
EMBERCLINE_HOOK_SCRIPT="$INSTALL_DIR/embercline-hook.mjs" \
EMBERCLINE_HOOK_COMMAND="$HOOK_CMD" \
EMBERCLINE_NO_HOOK="$NO_HOOK" \
node -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const configFile = process.env.EMBERCLINE_CFG_FILE;
const url = process.env.EMBERCLINE_CFG_URL;
const stateFile = process.env.EMBERCLINE_CFG_STATE_FILE;
const hooksFile = process.env.EMBERCLINE_HOOKS_FILE;
const hookScript = process.env.EMBERCLINE_HOOK_SCRIPT;
const hookCommand = process.env.EMBERCLINE_HOOK_COMMAND;
const noHook = process.env.EMBERCLINE_NO_HOOK === "1";

const controlRe = /[\x00-\x1f\x7f]/;
if (!hookScript || controlRe.test(hookScript)) {
  throw new Error("Hook script path contains disallowed control characters");
}

const parsedUrl = new URL(url);
if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
  throw new Error("URL must use https:// (or http:// for loopback)");
}
const host = parsedUrl.hostname.toLowerCase().replace(/\.+$/, "");
const isLoopback =
  host === "127.0.0.1" ||
  host === "localhost" ||
  host === "[::1]" ||
  host === "::1";
if (parsedUrl.protocol === "http:" && !isLoopback) {
  throw new Error(`URL must use https:// for non-loopback host (${host})`);
}
if (
  host === "example.com" ||
  host === "example.net" ||
  host === "example.org" ||
  host.endsWith(".example.com") ||
  host.endsWith(".example.net") ||
  host.endsWith(".example.org") ||
  host === "example" ||
  host.endsWith(".example") ||
  host === "invalid" ||
  host.endsWith(".invalid")
) {
  throw new Error(`URL uses a reserved RFC 2606 example/invalid host (${host})`);
}
const normalizedUrl = parsedUrl.toString().replace(/\/+$/, "");

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function registerHook() {
  let hooks = {};
  if (fs.existsSync(hooksFile)) {
    const raw = fs.readFileSync(hooksFile, "utf8");
    if (raw.trim().length > 0) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Existing hooks file is not a JSON object: ${hooksFile}`);
      }
      hooks = parsed;
    }
  }

  hooks.embercline = {
    Stop: [
      {
        type: "command",
        command: hookCommand,
        timeout: 5,
      },
    ],
  };

  writeJsonAtomic(hooksFile, hooks);
}

async function main() {
  writeJsonAtomic(configFile, { url: normalizedUrl });
  const { prepareStateFile, removeInvalidRecordStatus } = await import(
    pathToFileURL(hookScript).href
  );
  let stateResult;
  let removedRecordStatus;
  try {
    removedRecordStatus = removeInvalidRecordStatus(stateFile);
    stateResult = prepareStateFile(stateFile);
  } catch (err) {
    process.stderr.write(`embercline-install: could not prepare the state directory: ${err.message}\n`);
    process.stderr.write("embercline-install: hooks.json was not changed; run the install again\n");
    process.exit(1);
  }
  if (!noHook) {
    registerHook();
  }
  process.stdout.write(`${stateResult}\n${removedRecordStatus ?? ""}\n`);
}
main();
')"

{
  IFS= read -r STATE_RESULT
  IFS= read -r REMOVED_RECORD_STATUS || true
} <<EOF
$PREPARED
EOF

if [ "$NO_HOOK" -eq 1 ]; then
  HOOK_RESULT="$(remove_hook "the Stop hook was not removed; fix the file and run the install again")"
fi

echo "embercline-install: installed to $INSTALL_DIR"
echo "embercline-install: configured endpoint in $CONFIG_FILE"
if [ "$STATE_RESULT" = "recreated" ]; then
  printf '%s\n' "embercline-install: recreated state file $STATE_FILE because its contents were not valid; responses from before this install are not sent"
fi
if [ -n "$REMOVED_RECORD_STATUS" ]; then
  printf '%s\n' "embercline-install: removed $REMOVED_RECORD_STATUS because its contents were not valid"
fi
if [ "$NO_HOOK" -eq 1 ]; then
  if [ "$HOOK_RESULT" = "removed" ]; then
    printf '%s\n' "embercline-install: removed Stop hook from $HOOKS_FILE (--no-hook)"
  else
    echo "embercline-install: skipped Stop hook registration (--no-hook)"
  fi
  echo "embercline-install: observations are not sent automatically without the Stop hook"
  printf '%s\n' "embercline-install: to print the observations that would be sent, without sending them: $PREVIEW_CMD"
  printf '%s\n' "embercline-install: to register the Stop hook and start sending: $REGISTER_CMD"
  printf '%s\n' "embercline-install: to check local status: $STATUS_CMD"
  printf '%s\n' "embercline-install: to uninstall: $UNINSTALL_CMD"
else
  echo "embercline-install: registered Stop hook in $HOOKS_FILE"
  printf '%s\n' "embercline-install: after each agy turn ends, the Stop hook sends unsent prompt-cache observations from the last 60 minutes to $ENDPOINT_URL"
  echo "embercline-install: fields sent: model, route, gap_seconds, age_seconds, cache_hit, read_ratio_band (the server derives one of 4 regions from the connection and keeps data for 60 minutes)"
  echo "embercline-install: prompt text, file paths, and conversation IDs are not sent"
  printf '%s\n' "embercline-install: to stop sending and uninstall: $UNINSTALL_CMD"
  printf '%s\n' "embercline-install: to check delivery after a turn: $STATUS_CMD"
fi
