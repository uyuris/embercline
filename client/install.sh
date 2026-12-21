#!/bin/sh
set -eu

usage() {
  cat <<'EOF'
Usage:
  sh client/install.sh --url <EMBERCLINE_URL> [--no-hook]
  sh client/install.sh --uninstall
  curl -fsSL "<EMBERCLINE_URL>/install.sh" | sh -s -- --url "<EMBERCLINE_URL>" [--no-hook]

Options:
  --url <url>   Server base URL (or set EMBERCLINE_URL)
  --no-hook     Install CLI scripts and config.json only; do not modify hooks.json
  --uninstall   Remove installed scripts, config, state, and hooks.embercline (does not require --url)
  -h, --help    Show this help and exit 0

Paths:
  1. ~/.local/share/embercline/{filter.mjs,embercline-hook.mjs}  (EMBERCLINE_INSTALL_DIR)
  2. ~/.config/embercline/config.json                            (EMBERCLINE_CONFIG_FILE)
  3. ~/.gemini/config/hooks.json                                 (AGY_HOOKS_FILE, skipped with --no-hook)
  4. ~/.local/state/embercline/state.json                        (EMBERCLINE_STATE_FILE, created at runtime)

Uninstall:
  sh client/install.sh --uninstall
  (or remove the 4 paths and hooks.embercline in hooks.json manually)

Environment overrides:
  EMBERCLINE_URL, EMBERCLINE_INSTALL_DIR, EMBERCLINE_CONFIG_FILE,
  EMBERCLINE_STATE_FILE, AGY_HOOKS_FILE, EMBERCLINE_RAW_BASE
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

if [ "$UNINSTALL" -eq 1 ]; then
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

  rm -f "$INSTALL_DIR/filter.mjs" "$INSTALL_DIR/embercline-hook.mjs"
  rmdir "$INSTALL_DIR" 2>/dev/null || true

  rm -f "$CONFIG_FILE"
  rmdir "$(dirname -- "$CONFIG_FILE")" 2>/dev/null || true

  rm -f "$STATE_FILE" "${STATE_FILE}.lock"
  rmdir "$(dirname -- "$STATE_FILE")" 2>/dev/null || true

  if [ -f "$HOOKS_FILE" ]; then
    if ! command -v node >/dev/null 2>&1; then
      echo "embercline-install: node is required to remove hooks.embercline from $HOOKS_FILE" >&2
      exit 1
    fi
    EMBERCLINE_HOOKS_FILE="$HOOKS_FILE" node -e '
const fs = require("node:fs");
const hooksFile = process.env.EMBERCLINE_HOOKS_FILE;
const raw = fs.readFileSync(hooksFile, "utf8");
if (raw.trim().length === 0) {
  process.exit(0);
}
const parsed = JSON.parse(raw);
if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
  throw new Error(`Existing hooks file is not a JSON object: ${hooksFile}`);
}
if (!Object.prototype.hasOwnProperty.call(parsed, "embercline")) {
  process.exit(0);
}
delete parsed.embercline;
const tmpPath = `${hooksFile}.${process.pid}.tmp`;
fs.writeFileSync(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
fs.renameSync(tmpPath, hooksFile);
'
  fi

  echo "embercline-install: removed client scripts from $INSTALL_DIR"
  echo "embercline-install: removed config $CONFIG_FILE"
  echo "embercline-install: removed state $STATE_FILE"
  echo "embercline-install: removed hooks.embercline from $HOOKS_FILE (if present)"
  exit 0
fi

if [ -z "$URL" ]; then
  echo "embercline-install: EMBERCLINE_URL is required (pass --url <URL> or set EMBERCLINE_URL)" >&2
  exit 1
fi

case "$URL" in
  http://*|https://*)
    ;;
  *)
    echo "embercline-install: URL must start with http:// or https://: $URL" >&2
    exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "embercline-install: node (>= 24) is required but not found in PATH" >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "embercline-install: Node.js >= 24 is required (found v$(node -p 'process.versions.node'))" >&2
  exit 1
fi

ORIGIN="$(EMBERCLINE_CFG_URL="$URL" node -e '
const raw = process.env.EMBERCLINE_CFG_URL;
let u;
try {
  u = new URL(raw);
} catch {
  process.stderr.write(`embercline-install: invalid URL: ${raw}\n`);
  process.exit(1);
}
if (u.protocol !== "http:" && u.protocol !== "https:") {
  process.stderr.write(`embercline-install: URL must use http or https protocol: ${raw}\n`);
  process.exit(1);
}
const host = u.hostname.toLowerCase().replace(/\.+$/, "");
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
  process.stderr.write(`embercline-install: URL uses a reserved RFC 2606 example/invalid host (${host}); pass your actual Embercline endpoint URL\n`);
  process.exit(1);
}
process.stdout.write(u.origin);
')"

if [ -z "${HOME:-}" ]; then
  echo "embercline-install: HOME is not set" >&2
  exit 1
fi

INSTALL_DIR="${EMBERCLINE_INSTALL_DIR:-$HOME/.local/share/embercline}"
CONFIG_FILE="${EMBERCLINE_CONFIG_FILE:-$HOME/.config/embercline/config.json}"
HOOKS_FILE="${AGY_HOOKS_FILE:-$HOME/.gemini/config/hooks.json}"

mkdir -p "$INSTALL_DIR"

SCRIPT_DIR=""
if [ -n "${0:-}" ] && [ -f "$0" ]; then
  SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
fi

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/filter.mjs" ] && [ -f "$SCRIPT_DIR/embercline-hook.mjs" ]; then
  cp "$SCRIPT_DIR/filter.mjs" "$INSTALL_DIR/filter.mjs"
  cp "$SCRIPT_DIR/embercline-hook.mjs" "$INSTALL_DIR/embercline-hook.mjs"
else
  if [ -n "${EMBERCLINE_RAW_BASE:-}" ]; then
    RAW_BASE="${EMBERCLINE_RAW_BASE%/}"
  else
    RAW_BASE="${ORIGIN}/client"
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "embercline-install: curl is required to download client files from $RAW_BASE" >&2
    exit 1
  fi
  curl -fsSL "$RAW_BASE/filter.mjs" -o "$INSTALL_DIR/filter.mjs"
  curl -fsSL "$RAW_BASE/embercline-hook.mjs" -o "$INSTALL_DIR/embercline-hook.mjs"
fi

chmod 755 "$INSTALL_DIR/embercline-hook.mjs"

EMBERCLINE_CFG_FILE="$CONFIG_FILE" \
EMBERCLINE_CFG_URL="$URL" \
EMBERCLINE_HOOKS_FILE="$HOOKS_FILE" \
EMBERCLINE_HOOK_SCRIPT="$INSTALL_DIR/embercline-hook.mjs" \
EMBERCLINE_NO_HOOK="$NO_HOOK" \
node -e '
const fs = require("node:fs");
const path = require("node:path");

const configFile = process.env.EMBERCLINE_CFG_FILE;
const url = process.env.EMBERCLINE_CFG_URL;
const hooksFile = process.env.EMBERCLINE_HOOKS_FILE;
const hookScript = process.env.EMBERCLINE_HOOK_SCRIPT;
const noHook = process.env.EMBERCLINE_NO_HOOK === "1";

// Validate URL strictly before writing config
const parsedUrl = new URL(url);
if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
  throw new Error("URL must use http or https protocol");
}
const host = parsedUrl.hostname.toLowerCase().replace(/\.+$/, "");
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
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

writeJsonAtomic(configFile, { url: normalizedUrl });

if (!noHook) {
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
        command: `node "${hookScript}" --hook`,
        timeout: 5,
      },
    ],
  };

  writeJsonAtomic(hooksFile, hooks);
}
'

echo "embercline-install: installed to $INSTALL_DIR"
echo "embercline-install: configured endpoint in $CONFIG_FILE"
if [ "$NO_HOOK" -eq 1 ]; then
  echo "embercline-install: skipped Stop hook registration (--no-hook)"
else
  echo "embercline-install: registered Stop hook in $HOOKS_FILE"
fi
