#!/bin/sh

# The whole installer is one function that the last line calls, so that a script cut off
# while it is piped to sh runs nothing.
embercline_install_main() {
set -eu

# Set to 1 in the copy placed in EMBERCLINE_INSTALL_DIR, so that its --uninstall
# removes the directory it was installed to.
INSTALLED_COPY=0

usage() {
  cat <<'EOF'
Usage:
  sh client/install.sh --url <EMBERCLINE_URL> [--no-hook | --dry-run]
  sh client/install.sh --uninstall
  curl -fsSL "<EMBERCLINE_URL>/install.sh" | sh -s -- --url "<EMBERCLINE_URL>" [--no-hook | --dry-run]

What it does:
  Registers an agy Stop hook that sends unsent prompt-cache observations from
  the last 60 minutes to <EMBERCLINE_URL> after each turn ends (not
  registered with --no-hook).
  Fields sent: model, gap_seconds, age_seconds, cache_hit, context_tokens_band.
  Not sent: prompt text, file paths, conversation IDs.
  Check delivery: embercline --status

View the data without installing:
  curl -fsSL "<EMBERCLINE_URL>/install.sh" | sh -s -- --url "<EMBERCLINE_URL>" --dry-run
  Prints the observations built from the last 60 minutes of local agy records.
  Installs no files and sends no observations. After installation, only
  responses from after the Stop hook is registered are sent automatically.

Options:
  --url <url>   Server base URL (or set EMBERCLINE_URL)
  --no-hook     Install scripts, config.json, and state.json without the Stop hook; if hooks.embercline is already registered,
                remove only that entry. Run again without --no-hook to resume automatic sending
  --dry-run     Print the observations that would be sent, without installing files or sending them
                (cannot be combined with --no-hook or --uninstall)
  --uninstall   Remove installed scripts, config, state, the embercline link, and hooks.embercline (does not require --url)
  -h, --help    Show this help and exit 0

Paths:
  1. ~/.local/share/embercline/{filter.mjs,embercline-hook.mjs,install.sh}  (EMBERCLINE_INSTALL_DIR)
  2. ~/.config/embercline/config.json                                       (EMBERCLINE_CONFIG_FILE)
  3. ~/.gemini/config/hooks.json                                            (AGY_HOOKS_FILE, hooks.embercline is removed with --no-hook)
  4. ~/.local/state/embercline/state.json                                   (EMBERCLINE_STATE_FILE, kept if valid)
  5. ~/.local/bin/embercline                                                (link to embercline-hook.mjs, created only by an install to the default directory)

Uninstall:
  sh ~/.local/share/embercline/install.sh --uninstall
  (or remove the 5 paths and hooks.embercline in hooks.json manually)

Environment overrides:
  EMBERCLINE_URL, EMBERCLINE_INSTALL_DIR, EMBERCLINE_CONFIG_FILE,
  EMBERCLINE_STATE_FILE, AGY_HOOKS_FILE, EMBERCLINE_RAW_BASE
  The _DIR and _FILE variables take absolute paths (starting with /).
EOF
}

URL="${EMBERCLINE_URL:-}"
NO_HOOK=0
UNINSTALL=0
DRY_RUN=0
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
    --dry-run)
      DRY_RUN=1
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

if [ "$DRY_RUN" -eq 1 ] && { [ "$NO_HOOK" -eq 1 ] || [ "$UNINSTALL" -eq 1 ]; }; then
  echo "embercline-install: --dry-run cannot be combined with --no-hook or --uninstall" >&2
  usage >&2
  exit 1
fi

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

# Prints the directory $1 without symbolic links. A part that does not exist yet is kept as written.
resolve_dir() {
  dir="$1"
  missing=""
  while [ ! -d "$dir" ]; do
    case "${dir##*/}" in
      ''|.) ;;
      *) missing="/${dir##*/}$missing" ;;
    esac
    dir="${dir%/*}"
    [ -n "$dir" ] || dir=/
  done
  dir="$(CDPATH='' cd -P -- "$dir" && pwd -P)"
  printf '%s\n' "${dir%/}$missing"
}

# Sets COMMAND_LINK to the link that makes the embercline command, or to an empty value when
# INSTALL_DIR is not the default directory. HOME can be unset or relative only in that case.
set_command_link() {
  COMMAND_LINK=""
  if [ -z "${EMBERCLINE_INSTALL_DIR:-}" ]; then
    require_absolute_path HOME "$HOME"
  fi
  case "${HOME:-}" in
    /*) ;;
    *) return 0 ;;
  esac
  default_dir="$HOME/.local/share/embercline"
  if [ "$INSTALL_DIR" = "$default_dir" ] || [ "$(resolve_dir "$INSTALL_DIR")" = "$(resolve_dir "$default_dir")" ]; then
    COMMAND_LINK="$HOME/.local/bin/embercline"
  fi
}

command_link_exists() {
  [ -e "$COMMAND_LINK" ] || [ -L "$COMMAND_LINK" ]
}

# Succeeds when COMMAND_LINK is a link to embercline-hook.mjs in INSTALL_DIR, even if that file is missing
is_own_command_link() {
  [ -L "$COMMAND_LINK" ] || return 1
  link_target="$(readlink "$COMMAND_LINK")" || return 1
  case "$link_target" in
    /*) ;;
    *) link_target="${COMMAND_LINK%/*}/$link_target" ;;
  esac
  [ "$link_target" = "$INSTALL_DIR/embercline-hook.mjs" ] && return 0
  [ "${link_target##*/}" = embercline-hook.mjs ] || return 1
  [ "$(resolve_dir "${link_target%/*}")" = "$(resolve_dir "$INSTALL_DIR")" ]
}

# Stops before anything changes when COMMAND_LINK cannot be created
check_command_link() {
  bin_dir="${COMMAND_LINK%/*}"
  remedy="move or remove it"
  if is_own_command_link; then
    return 0
  elif [ -L "$COMMAND_LINK" ] && [ ! -e "$COMMAND_LINK" ]; then
    problem="a symbolic link whose target does not exist is in the place of the embercline command: $COMMAND_LINK"
  elif [ -L "$COMMAND_LINK" ]; then
    problem="a symbolic link to another place is in the place of the embercline command: $COMMAND_LINK"
  elif [ -d "$COMMAND_LINK" ]; then
    problem="a directory is in the place of the embercline command: $COMMAND_LINK"
  elif [ -e "$COMMAND_LINK" ]; then
    problem="another file is in the place of the embercline command: $COMMAND_LINK"
  elif [ ! -d "$bin_dir" ] && { [ -e "$bin_dir" ] || [ -L "$bin_dir" ]; }; then
    problem="the place for the embercline command is not a directory: $bin_dir"
  elif [ -d "$bin_dir" ] && { [ ! -w "$bin_dir" ] || [ ! -x "$bin_dir" ]; }; then
    problem="cannot write to the directory for the embercline command: $bin_dir"
    remedy="make it writable"
  else
    return 0
  fi
  printf 'embercline-install: %s\n' "$problem" >&2
  echo "embercline-install: nothing was changed; $remedy and run the install again, or set EMBERCLINE_INSTALL_DIR to another directory to install without the embercline command" >&2
  exit 1
}

# Node functions shared by every step that reads or updates the hooks file.
# openHooks finds the file to update: the hooks file itself, or the file that a symbolic link
# leads to. target is null when the link leads to no file, which only allowMissingTarget accepts.
HOOKS_JS='
function openHooks(hooksFile, advice, allowMissingTarget) {
  const fs = require("node:fs");
  const path = require("node:path");
  const fail = (problem, hint = advice) => {
    process.stderr.write(`embercline-install: ${problem}: ${hooksFile}\n`);
    process.stderr.write(`embercline-install: ${hint}\n`);
    process.exit(1);
  };
  const attempt = (action) => {
    try {
      return { value: action() };
    } catch (err) {
      return { code: err.code };
    }
  };
  const entry = attempt(() => fs.lstatSync(hooksFile));
  if (entry.code === "ENOENT") {
    return { target: hooksFile, linkedFile: "", mode: 0o600, hooks: {} };
  }
  if (entry.code) {
    fail(`cannot read the hooks file (${entry.code})`);
  }
  let target = hooksFile;
  let stat = entry.value;
  let linkedFile = "";
  if (stat.isSymbolicLink()) {
    const resolved = attempt(() => {
      const file = fs.realpathSync(hooksFile);
      return { file, stat: fs.statSync(file) };
    });
    if (resolved.code === "ENOENT") {
      if (!allowMissingTarget) {
        fail(
          "the hooks file is a symbolic link whose target does not exist",
          `${advice}, or use --no-hook to install without the Stop hook`,
        );
      }
      return { target: null, linkedFile: "", mode: 0o600, hooks: {} };
    }
    if (resolved.code) {
      fail(`cannot resolve the hooks file (${resolved.code})`);
    }
    target = resolved.value.file;
    stat = resolved.value.stat;
    // Control characters are replaced before the path reaches the terminal
    linkedFile = target.replace(/[\x00-\x1f\x7f]/g, "?");
  }
  if (!stat.isFile()) {
    fail("the hooks file is not a regular file");
  }
  if (linkedFile) {
    const { code } = attempt(() => {
      fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK);
      fs.accessSync(path.dirname(target), fs.constants.W_OK | fs.constants.X_OK);
    });
    if (code) {
      fail(`cannot update the target of the hooks file (${code})`);
    }
  }
  const raw = attempt(() => fs.readFileSync(target, "utf8"));
  if (raw.code) {
    fail(`cannot read the hooks file (${raw.code})`);
  }
  let hooks = {};
  if (raw.value.trim().length > 0) {
    try {
      hooks = JSON.parse(raw.value);
    } catch {
      hooks = undefined;
    }
    if (hooks === undefined) {
      fail("hooks file is not valid JSON");
    }
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
      fail("hooks file is not a JSON object");
    }
  }
  return { target, linkedFile, mode: stat.mode & 0o777, hooks };
}
function writeJsonAtomic(filePath, data, mode) {
  const fs = require("node:fs");
  const random = require("node:crypto").randomBytes(8).toString("hex");
  const tmpPath = `${filePath}.${process.pid}.${random}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.chmodSync(tmpPath, mode);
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
'

# Removes only hooks.embercline. Prints "removed" or "kept", then the file that a symbolic link
# leads to (empty when the hooks file is not a link).
# $1 is shown when the hooks file cannot be used.
remove_hook() {
  if ! command -v node >/dev/null 2>&1; then
    if [ -e "$HOOKS_FILE" ] || [ -L "$HOOKS_FILE" ]; then
      echo "embercline-install: node is required to remove hooks.embercline from $HOOKS_FILE" >&2
      exit 1
    fi
    return
  fi
  EMBERCLINE_HOOKS_FILE="$HOOKS_FILE" EMBERCLINE_REMOVE_FAILURE="$1" node -e "$HOOKS_JS"'
const { target, linkedFile, mode, hooks } = openHooks(
  process.env.EMBERCLINE_HOOKS_FILE,
  process.env.EMBERCLINE_REMOVE_FAILURE,
  true,
);
const registered = Object.prototype.hasOwnProperty.call(hooks, "embercline");
if (registered) {
  delete hooks.embercline;
  writeJsonAtomic(target, hooks, mode);
}
process.stdout.write(`${registered ? "removed" : "kept"}\n${linkedFile}\n`);
'
}

# Sets the name of the hooks file in the completion output.
# $1 is the file that the symbolic link leads to, or empty.
name_hooks_file() {
  HOOKS_NAME="$HOOKS_FILE"
  if [ -n "$1" ]; then
    HOOKS_NAME="$1 (symlink $HOOKS_FILE)"
  fi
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
  set_command_link

  # Done first so that an invalid hooks file stops the uninstall before anything is removed.
  REMOVED_HOOK="$(remove_hook "nothing was removed; fix the file and run the uninstall again")"
  {
    IFS= read -r HOOK_RESULT || true
    IFS= read -r LINKED_HOOKS_FILE || true
  } <<EOF
$REMOVED_HOOK
EOF

  COMMAND_RESULT=""
  if [ -n "$COMMAND_LINK" ]; then
    if is_own_command_link; then
      rm -f "$COMMAND_LINK"
      COMMAND_RESULT="removed the embercline command $COMMAND_LINK"
    elif command_link_exists; then
      COMMAND_RESULT="kept $COMMAND_LINK because it is not a link to $INSTALL_DIR/embercline-hook.mjs"
    fi
  fi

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
  rm -f "$STATE_FILE" "$STATE_TMP."$TMP_SUFFIX \
    "${STATE_FILE}.lock" "$STATE_TMP.lock."$TMP_SUFFIX
  rmdir "$STATE_DIR" 2>/dev/null || true

  # Removed last so that a failure above leaves the local uninstaller in place.
  rm -f "$INSTALL_DIR/install.sh" "$INSTALL_DIR/install.sh."$TMP_SUFFIX \
    "$INSTALL_DIR/install.sh."$TMP_SUFFIX.marked
  rmdir "$INSTALL_DIR" 2>/dev/null || true

  name_hooks_file "$LINKED_HOOKS_FILE"
  echo "embercline-install: removed client scripts from $INSTALL_DIR"
  if [ -n "$COMMAND_RESULT" ]; then
    printf '%s\n' "embercline-install: $COMMAND_RESULT"
  fi
  echo "embercline-install: removed config $CONFIG_FILE"
  echo "embercline-install: removed state $STATE_FILE"
  printf '%s\n' "embercline-install: removed hooks.embercline from $HOOKS_NAME (if present)"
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
set_command_link

VALIDATED="$(EMBERCLINE_CFG_URL="$URL" \
EMBERCLINE_CHK_RAW_BASE="${EMBERCLINE_RAW_BASE:-}" \
EMBERCLINE_CHK_INSTALL_DIR="$INSTALL_DIR" \
EMBERCLINE_CHK_CONFIG_FILE="$CONFIG_FILE" \
EMBERCLINE_CHK_STATE_FILE="$STATE_FILE" \
EMBERCLINE_CHK_HOOKS_FILE="$HOOKS_FILE" \
EMBERCLINE_CHK_NO_HOOK="$NO_HOOK" \
EMBERCLINE_CHK_DRY_RUN="$DRY_RUN" \
EMBERCLINE_CHK_COMMAND_LINK="$COMMAND_LINK" \
node -e "$HOOKS_JS"'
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
const noHook = process.env.EMBERCLINE_CHK_NO_HOOK === "1";
const dryRun = process.env.EMBERCLINE_CHK_DRY_RUN === "1";
if (!dryRun) {
  openHooks(
    process.env.EMBERCLINE_CHK_HOOKS_FILE,
    "nothing was changed; fix the file and run the install again",
    noHook,
  );
}
// Returns the directories that the registered command adds to PATH, without repeating one:
// 1. The first absolute directory in PATH whose node is the one running this script. It is not
//    resolved, so a link that a package manager updates stays usable.
// 2. The directory of the node file itself, which stays usable after a temporary link is gone.
function findNodeDirs() {
  const fs = require("node:fs");
  const path = require("node:path");
  const running = fs.realpathSync(process.execPath);
  const foundDir = process.env.PATH.split(":").find((entry) => {
    if (!path.isAbsolute(entry)) {
      return false;
    }
    try {
      return fs.realpathSync(path.join(entry, "node")) === running;
    } catch {
      return false;
    }
  });
  if (foundDir === undefined) {
    process.stderr.write(`embercline-install: no absolute directory in PATH contains the node that runs this install: ${running.replace(/[\x00-\x1f\x7f]/g, "?")}\n`);
    process.stderr.write("embercline-install: nothing was changed; add the directory of node to PATH as an absolute path and run the install again, or use --no-hook to install without the Stop hook\n");
    process.exit(1);
  }
  const realDir = path.dirname(running);
  for (const dir of [foundDir, realDir]) {
    if (!path.isAbsolute(dir) || controlRe.test(dir) || dir.includes(":")) {
      process.stderr.write(`embercline-install: the directory of node must be an absolute path without control characters or colons: ${dir.replace(/[\x00-\x1f\x7f]/g, "?")}\n`);
      process.stderr.write("embercline-install: nothing was changed; run the install again with a node in another directory, or use --no-hook to install without the Stop hook\n");
      process.exit(1);
    }
  }
  return path.resolve(foundDir) === realDir ? [realDir] : [foundDir, realDir];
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
const hookFileCommand = `node ${shellSingleQuote(`${installDir}/embercline-hook.mjs`)}`;
const cliCommand = process.env.EMBERCLINE_CHK_COMMAND_LINK ? "embercline" : hookFileCommand;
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
    `${cliCommand} --status`,
  ),
  withOverrides(
    ["EMBERCLINE_CONFIG_FILE", "EMBERCLINE_STATE_FILE"],
    `${cliCommand} --dry-run`,
  ),
  withOverrides(
    ["EMBERCLINE_INSTALL_DIR", "EMBERCLINE_CONFIG_FILE", "EMBERCLINE_STATE_FILE", "AGY_HOOKS_FILE"],
    `sh ${shellSingleQuote(`${installDir}/install.sh`)} --url ${shellSingleQuote(endpointUrl)}`,
  ),
  hookFileCommand,
  // The directories come last in PATH, so they are used only where PATH has no node, as in cron or launchd
  noHook || dryRun
    ? ""
    : withOverrides(
        ["EMBERCLINE_CONFIG_FILE", "EMBERCLINE_STATE_FILE"],
        `PATH="$PATH":${findNodeDirs().map(shellSingleQuote).join(":")} node ${shellSingleQuote(`${installDir}/embercline-hook.mjs`)} --hook`,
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
  IFS= read -r HOOK_FILE_CMD
  IFS= read -r HOOK_CMD || true
} <<EOF
$VALIDATED
EOF

if [ "$DRY_RUN" -eq 1 ]; then
  # Holds the scripts only while this runs; nothing is placed in INSTALL_DIR
  PREVIEW_DIR=""
  trap '[ -z "$PREVIEW_DIR" ] || rm -rf "$PREVIEW_DIR"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if ! PREVIEW_DIR="$(mktemp -d "${TMPDIR:-/tmp}/embercline-dry-run.XXXXXX")"; then
    echo "embercline-install: failed to create a temporary directory" >&2
    exit 1
  fi
  STAGE_DIR="$PREVIEW_DIR"
  STAGED_SUFFIX=""
else
  if [ -n "$COMMAND_LINK" ]; then
    check_command_link
  fi
  (umask 077 && mkdir -p "$INSTALL_DIR")
  STAGE_DIR="$INSTALL_DIR"
  STAGED_SUFFIX=".$$.$INSTALL_RAND.tmp"
fi

# Prints $1 and stops, leaving no temporary file
abort_placement() {
  echo "embercline-install: $1" >&2
  rm -f "$STAGE_DIR/filter.mjs$STAGED_SUFFIX"
  rm -f "$STAGE_DIR/embercline-hook.mjs$STAGED_SUFFIX"
  rm -f "$STAGE_DIR/install.sh$STAGED_SUFFIX"
  rm -f "$STAGE_DIR/install.sh$STAGED_SUFFIX.marked"
  exit 1
}

# Places $3 in STAGE_DIR, for an install as the temporary file that replaces $INSTALL_DIR/$3
stage_file() {
  mode_kind="$1"
  src_or_url="$2"
  name="$3"
  file_mode="$4"
  tmp="$STAGE_DIR/$name$STAGED_SUFFIX"
  if [ "$mode_kind" = "copy" ]; then
    if ! (umask 077 && cp "$src_or_url" "$tmp"); then
      abort_placement "failed to copy $src_or_url"
    fi
  else
    case "$src_or_url" in
      https://*)
        if ! (umask 077 && curl -fsSL --proto =https --proto-redir =https "$src_or_url" -o "$tmp"); then
          abort_placement "failed to download $src_or_url"
        fi
        ;;
      *)
        if ! (umask 077 && curl -fsSL --proto =http --max-redirs 0 "$src_or_url" -o "$tmp"); then
          abort_placement "failed to download $src_or_url"
        fi
        ;;
    esac
  fi
  if [ ! -s "$tmp" ]; then
    abort_placement "fetched file is empty: $src_or_url"
  fi
  if [ "$name" = "install.sh" ]; then
    if ! (umask 077 && awk '
      /^INSTALLED_COPY=[01]$/ { $0 = "INSTALLED_COPY=1"; found = 1 }
      { print }
      END { exit !found }
    ' "$tmp" >"$tmp.marked"); then
      abort_placement "not an embercline install script: $src_or_url"
    fi
    if ! mv "$tmp.marked" "$tmp"; then
      abort_placement "failed to prepare $STAGE_DIR/$name"
    fi
  fi
  if ! chmod "$file_mode" "$tmp"; then
    abort_placement "failed to set the mode of $STAGE_DIR/$name"
  fi
}

SCRIPT_DIR="$(script_dir)"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/filter.mjs" ] && [ -f "$SCRIPT_DIR/embercline-hook.mjs" ] && { [ "$DRY_RUN" -eq 1 ] || [ -f "$SCRIPT_DIR/install.sh" ]; }; then
  stage_file copy "$SCRIPT_DIR/filter.mjs" filter.mjs 600
  stage_file copy "$SCRIPT_DIR/embercline-hook.mjs" embercline-hook.mjs 755
  if [ "$DRY_RUN" -eq 0 ]; then
    stage_file copy "$SCRIPT_DIR/install.sh" install.sh 755
  fi
else
  if ! command -v curl >/dev/null 2>&1; then
    echo "embercline-install: curl is required to download client files from $RAW_BASE" >&2
    exit 1
  fi
  stage_file curl "$RAW_BASE/filter.mjs" filter.mjs 600
  stage_file curl "$RAW_BASE/embercline-hook.mjs" embercline-hook.mjs 755
  if [ "$DRY_RUN" -eq 0 ]; then
    stage_file curl "$INSTALLER_URL" install.sh 755
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  node "$STAGE_DIR/embercline-hook.mjs" --dry-run --url "$URL"
  echo "embercline-install: this is a preview from the last 60 minutes of local agy records; no files were installed and no observations were sent. After installation, only responses from after the Stop hook is registered are sent automatically" >&2
  exit 0
fi

# Replaces the installed files only after all three are ready
for name in filter.mjs embercline-hook.mjs install.sh; do
  if ! mv "$INSTALL_DIR/$name$STAGED_SUFFIX" "$INSTALL_DIR/$name"; then
    abort_placement "failed to replace $INSTALL_DIR/$name"
  fi
done

if [ -n "$COMMAND_LINK" ] && ! command_link_exists; then
  mkdir -p "${COMMAND_LINK%/*}"
  ln -s "$INSTALL_DIR/embercline-hook.mjs" "$COMMAND_LINK"
fi

PREPARED="$(EMBERCLINE_CFG_FILE="$CONFIG_FILE" \
EMBERCLINE_CFG_URL="$URL" \
EMBERCLINE_CFG_STATE_FILE="$STATE_FILE" \
EMBERCLINE_HOOKS_FILE="$HOOKS_FILE" \
EMBERCLINE_HOOK_SCRIPT="$INSTALL_DIR/embercline-hook.mjs" \
EMBERCLINE_HOOK_COMMAND="$HOOK_CMD" \
EMBERCLINE_NO_HOOK="$NO_HOOK" \
node -e "$HOOKS_JS"'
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

function openHooksToRegister() {
  return openHooks(
    hooksFile,
    "the Stop hook was not registered; fix the file and run the install again",
    false,
  );
}

// Returns the file that a symbolic link leads to, or an empty string
function registerHook() {
  const { target, linkedFile, mode, hooks } = openHooksToRegister();
  hooks.embercline = {
    Stop: [
      {
        type: "command",
        command: hookCommand,
        timeout: 5,
      },
    ],
  };
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  writeJsonAtomic(target, hooks, mode);
  return linkedFile;
}

async function main() {
  fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
  writeJsonAtomic(configFile, { url: normalizedUrl }, 0o600);
  const { hasStopHook, prepareStateFile } = await import(pathToFileURL(hookScript).href);
  // Done before the registration, so that no turn that ends in between sends earlier responses
  const resuming = !noHook && !hasStopHook(openHooksToRegister().hooks);
  let stateResult;
  try {
    stateResult = prepareStateFile(stateFile, resuming);
  } catch (err) {
    process.stderr.write(`embercline-install: could not prepare the state directory: ${err.message}\n`);
    process.stderr.write("embercline-install: hooks.json was not changed; run the install again\n");
    process.exit(1);
  }
  const linkedFile = noHook ? "" : registerHook();
  process.stdout.write(`${stateResult}\n${linkedFile}\n`);
}
main();
')"

{
  IFS= read -r STATE_RESULT
  IFS= read -r LINKED_HOOKS_FILE || true
} <<EOF
$PREPARED
EOF

if [ "$NO_HOOK" -eq 1 ]; then
  REMOVED_HOOK="$(remove_hook "the Stop hook was not removed; fix the file and run the install again")"
  {
    IFS= read -r HOOK_RESULT
    IFS= read -r LINKED_HOOKS_FILE || true
  } <<EOF
$REMOVED_HOOK
EOF
fi

name_hooks_file "$LINKED_HOOKS_FILE"
echo "embercline-install: installed to $INSTALL_DIR"
if [ -n "$COMMAND_LINK" ]; then
  printf '%s\n' "embercline-install: linked the embercline command $COMMAND_LINK to $INSTALL_DIR/embercline-hook.mjs"
  case ":$PATH:" in
    *":${COMMAND_LINK%/*}:"*|*":${COMMAND_LINK%/*}/:"*) ;;
    *)
      printf '%s\n' "embercline-install: ${COMMAND_LINK%/*} is not in PATH; add it to PATH, or run $HOOK_FILE_CMD in place of embercline"
      ;;
  esac
fi
echo "embercline-install: configured endpoint in $CONFIG_FILE"
if [ "$STATE_RESULT" = "recreated" ]; then
  printf '%s\n' "embercline-install: recreated state file $STATE_FILE because its contents were not valid; responses from before this install are not sent"
fi
if [ "$NO_HOOK" -eq 1 ]; then
  if [ "$HOOK_RESULT" = "removed" ]; then
    printf '%s\n' "embercline-install: removed Stop hook from $HOOKS_NAME (--no-hook)"
  else
    echo "embercline-install: skipped Stop hook registration (--no-hook)"
  fi
  echo "embercline-install: observations are not sent automatically without the Stop hook"
  printf '%s\n' "embercline-install: to print the unsent observations from responses after the installation time in state.json, without sending them: $PREVIEW_CMD"
  printf '%s\n' "embercline-install: to register the Stop hook and start sending: $REGISTER_CMD"
  printf '%s\n' "embercline-install: to check local status: $STATUS_CMD"
  printf '%s\n' "embercline-install: to uninstall: $UNINSTALL_CMD"
else
  printf '%s\n' "embercline-install: registered Stop hook in $HOOKS_NAME"
  printf '%s\n' "embercline-install: after each agy turn ends, the Stop hook sends unsent prompt-cache observations from the last 60 minutes to $ENDPOINT_URL"
  echo "embercline-install: fields sent: model, gap_seconds, age_seconds, cache_hit, context_tokens_band (the server derives one of 4 regions from the connection and keeps data for 60 minutes)"
  echo "embercline-install: prompt text, file paths, and conversation IDs are not sent"
  printf '%s\n' "embercline-install: to stop sending and uninstall: $UNINSTALL_CMD"
  printf '%s\n' "embercline-install: to check delivery after a turn: $STATUS_CMD"
fi
}

# In braces, the call is complete only at the last character: cut anywhere before it, nothing runs.
{ embercline_install_main "$@"; }
