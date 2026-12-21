#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeLocalSettingsHash,
  evaluateTranscriptPairs,
  isLowercaseUuid,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_GAP_SECONDS,
  normalizeBaseModel,
  normalizeEndpointUrl,
  parseStrictIntArg,
  ROUTE_RE,
  resolveConversationId,
  scanTranscriptTail,
  validateWeatherQueryParams,
} from "./filter.mjs";

const SEND_HTTP_TIMEOUT_MS = 3000;
const WEATHER_HTTP_TIMEOUT_MS = 5000;
const MAX_CONVERSATIONS_TRACKED = 64;
export const MAX_BATCH_OBSERVATIONS = 64;
const LOCK_ACQUIRE_DEADLINE_MS = 10000;
const LOCK_BACKOFF_INITIAL_MS = 50;
const LOCK_BACKOFF_MAX_MS = 400;
export const LOCK_STALE_TTL_MS = 60_000;
export const MAX_STDIN_BYTES = 65_536;
const WEATHER_QUERY_KEYS = ["resolution", "window", "model", "region", "route"];
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const HELP_TEXT = [
  "Usage:",
  "  node embercline-hook.mjs [options] [transcript_path]",
  "  node embercline-hook.mjs --record --model <name> --gap <0..3600> (--hit | --miss | --input-tokens <int> --cache-read-tokens <int>) [--route <slug>] [--url <url>] [--detach]",
  "",
  "Modes:",
  "  (default)        Reads recent agy transcripts (within 60m, or --transcript),",
  "                   sends unsent observations in batches (up to 64) via POST",
  "                   /api/v1/observations, updates state.json after HTTP 2xx,",
  "                   and prints WeatherSnapshot JSON (uses GET /api/v1/weather",
  "                   when 0 observations are pending). Does not read stdin.",
  "  --record         Sends one observation via POST /api/v1/observations and",
  "                   prints response JSON to stdout (or exits 0 immediately",
  "                   after spawning a detached child when --detach is set).",
  "  --read-only      Fetches WeatherSnapshot JSON via GET /api/v1/weather only.",
  "                   Does not read transcripts or read/write state.json.",
  "  --dry-run <path> Evaluates a transcript locally and prints JSON to stdout.",
  "                   No network requests; does not modify state.json.",
  "  --hook           Stop hook entrypoint: reads hook JSON from stdin, spawns a",
  "                   detached --send child, prints {}, and exits 0.",
  "  --send           Sends unsent observations for --transcript in batches (up to",
  "                   64) via POST /api/v1/observations and updates state.json",
  "                   after HTTP 2xx.",
  "  -h, --help       Show this help and exit 0 without network or state access.",
  "",
  "Options:",
  "  --url <url>                    Server base URL (overrides EMBERCLINE_URL / config.json)",
  "  --transcript <path>            Target transcript.jsonl path",
  "  --conversation-id <uuid>       Lowercase conversation UUID override",
  "  --resolution <1..10>           Elapsed-time bucket size in minutes (query)",
  "  --window <5..60>               Aggregation window in minutes (query)",
  "  --model <name>                 Base model name (query or --record)",
  "  --region <APAC|NAM|EUR|OTHER>  Region filter (query)",
  "  --route <name>                 Route slug (query or --record)",
  "  --gap <0..3600>                Elapsed seconds since previous turn (--record)",
  "  --hit                          Record cache_hit=true (--record)",
  "  --miss                         Record cache_hit=false (--record)",
  "  --input-tokens <int>           Non-cached input token count (--record)",
  "  --cache-read-tokens <int>      Cache-read input token count (--record)",
  "  --detach                       Send asynchronously in a detached process (--record)",
  "  --settings-hash <hash>         Settings hash override (--dry-run only)",
  "  --now-epoch <sec>              Reference Unix epoch seconds (--dry-run only)",
  "",
  "Paths:",
  "  1. ~/.local/share/embercline/{filter.mjs,embercline-hook.mjs}  (EMBERCLINE_INSTALL_DIR)",
  "  2. ~/.config/embercline/config.json                            (EMBERCLINE_CONFIG_FILE)",
  "  3. ~/.gemini/config/hooks.json                                 (AGY_HOOKS_FILE, skipped with --no-hook)",
  "  4. ~/.local/state/embercline/state.json                        (EMBERCLINE_STATE_FILE, created at runtime)",
  "",
  "Uninstall:",
  "  sh client/install.sh --uninstall",
  "  (or remove the 4 paths and hooks.embercline in hooks.json manually)",
  "",
  "Environment variables:",
  "  EMBERCLINE_URL, EMBERCLINE_INSTALL_DIR, EMBERCLINE_CONFIG_FILE,",
  "  EMBERCLINE_STATE_FILE, AGY_HOOKS_FILE, AGY_HOME_DIR,",
  "  ANTIGRAVITY_CONVERSATION_ID",
  "",
].join("\n");

/**
 * @param {number} ms
 */
function sleepMs(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/**
 * @returns {string}
 */
function getConfigFilePath() {
  const fromEnv = process.env.EMBERCLINE_CONFIG_FILE;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  return path.join(os.homedir(), ".config", "embercline", "config.json");
}

/**
 * @returns {string}
 */
function getStateFilePath() {
  const fromEnv = process.env.EMBERCLINE_STATE_FILE;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  return path.join(os.homedir(), ".local", "state", "embercline", "state.json");
}

/**
 * Resolves Embercline endpoint URL strictly from CLI flag, EMBERCLINE_URL env,
 * or explicit config file. Fails fast if unset or reserved RFC 2606 example host.
 * @param {string | null} cliUrl
 * @returns {string}
 */
function resolveEndpointUrl(cliUrl) {
  if (cliUrl && cliUrl.length > 0) {
    return normalizeEndpointUrl(cliUrl);
  }
  const envUrl = process.env.EMBERCLINE_URL;
  if (envUrl && envUrl.length > 0) {
    return normalizeEndpointUrl(envUrl);
  }
  const configPath = getConfigFilePath();
  let raw;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "ENOENT"
    ) {
      throw new Error(
        `EMBERCLINE_URL is not set and config file was not found at ${configPath}`,
      );
    }
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${configPath}: ${msg}`);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.url !== "string" ||
    parsed.url.length === 0
  ) {
    throw new Error(
      `Config file ${configPath} must contain a non-empty string "url"`,
    );
  }
  return normalizeEndpointUrl(parsed.url);
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(
      err && typeof err === "object" && "code" in err && err.code === "EPERM",
    );
  }
}

/**
 * @param {import("node:fs").Stats} a
 * @param {import("node:fs").Stats} b
 * @returns {boolean}
 */
function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Probes an existing lock file and removes it if its TTL (60s) has expired
 * or its holder PID is dead or malformed.
 * @param {string} lockPath
 */
export function probeAndCleanStaleLock(lockPath) {
  let fd;
  try {
    fd = openSync(lockPath, "r");
  } catch {
    return;
  }
  let readStat;
  let content = "";
  try {
    readStat = fstatSync(fd);
    content = readStat.isFile() ? readFileSync(fd, "utf8") : "";
  } catch {
    return;
  } finally {
    closeSync(fd);
  }
  const isExpired = Date.now() - readStat.mtimeMs > LOCK_STALE_TTL_MS;
  const pidText = content.trim();
  if (
    !isExpired &&
    /^[1-9][0-9]*$/.test(pidText) &&
    processAlive(Number(pidText))
  ) {
    return;
  }
  let currentStat = null;
  try {
    currentStat = lstatSync(lockPath);
  } catch {
    currentStat = null;
  }
  if (currentStat !== null && sameFile(currentStat, readStat)) {
    rmSync(lockPath, { force: true });
  }
}

/**
 * Acquires an exclusive hardlink PID lock at `lockPath` with stale PID/TTL recovery.
 * Returns the lock file's `(dev, ino)` identity for safe ownership-checked release.
 * @param {string} lockPath
 * @returns {{ dev: number, ino: number }}
 */
export function acquireStateLock(lockPath) {
  const dir = path.dirname(lockPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_ACQUIRE_DEADLINE_MS;
  let backoff = LOCK_BACKOFF_INITIAL_MS;

  for (;;) {
    const staged = path.join(
      dir,
      `.${path.basename(lockPath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    writeFileSync(staged, `${process.pid}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    let linked = false;
    try {
      linkSync(staged, lockPath);
      linked = true;
    } catch (err) {
      rmSync(staged, { force: true });
      const code =
        err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code !== "EEXIST") {
        throw new Error(
          `Failed to acquire state lock ${lockPath}: ${String(code ?? err)}`,
        );
      }
      let shape = null;
      try {
        shape = lstatSync(lockPath);
      } catch {
        shape = null;
      }
      if (shape?.isDirectory()) {
        throw new Error(`State lock path is a directory: ${lockPath}`);
      }
    }

    if (linked) {
      let lockIdentity = null;
      try {
        const lockStat = lstatSync(lockPath);
        const stagedStat = lstatSync(staged);
        if (sameFile(lockStat, stagedStat)) {
          lockIdentity = { dev: lockStat.dev, ino: lockStat.ino };
        }
      } catch {
        lockIdentity = null;
      }
      rmSync(staged, { force: true });
      if (lockIdentity !== null) {
        return lockIdentity;
      }
      throw new Error(`State lock election verification failed: ${lockPath}`);
    }

    probeAndCleanStaleLock(lockPath);
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for state lock: ${lockPath}`);
    }
    sleepMs(backoff);
    backoff = Math.min(backoff * 2, LOCK_BACKOFF_MAX_MS);
  }
}

/**
 * Releases the state lock file only if its current `(dev, ino)` still matches
 * the identity recorded when this process acquired the lock.
 * @param {string} lockPath
 * @param {{ dev: number, ino: number }} lockIdentity
 */
export function releaseStateLock(lockPath, lockIdentity) {
  try {
    const currentStat = lstatSync(lockPath);
    if (
      currentStat.dev === lockIdentity.dev &&
      currentStat.ino === lockIdentity.ino
    ) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    // best-effort cleanup on exit
  }
}

/**
 * Validates version 1 per-conversation cursor state strictly (fail-fast, no legacy compat).
 * @param {unknown} raw
 * @param {string} statePath
 * @returns {{
 *   version: 1,
 *   conversations: Record<string, {
 *     last_step_index: number,
 *     last_epoch: number,
 *     last_model: string,
 *     last_total_tokens: number,
 *     last_settings_hash: string,
 *     updated_epoch: number,
 *   }>
 * }}
 */
function validateState(raw, statePath) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`State file ${statePath} must be a JSON object`);
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.version !== 1) {
    throw new Error(
      `State file ${statePath} has unsupported version: ${String(obj.version)} (expected 1)`,
    );
  }
  if (
    !obj.conversations ||
    typeof obj.conversations !== "object" ||
    Array.isArray(obj.conversations)
  ) {
    throw new Error(
      `State file ${statePath} must contain a "conversations" object`,
    );
  }
  /** @type {Record<string, {
   *   last_step_index: number,
   *   last_epoch: number,
   *   last_model: string,
   *   last_total_tokens: number,
   *   last_settings_hash: string,
   *   updated_epoch: number,
   * }>} */
  const conversations = {};
  for (const [cid, val] of Object.entries(
    /** @type {Record<string, unknown>} */ (obj.conversations),
  )) {
    if (
      !isLowercaseUuid(cid) ||
      !val ||
      typeof val !== "object" ||
      Array.isArray(val)
    ) {
      throw new Error(
        `State file ${statePath} has invalid conversation entry "${cid}"`,
      );
    }
    const c = /** @type {Record<string, unknown>} */ (val);
    if (
      typeof c.last_step_index !== "number" ||
      !Number.isInteger(c.last_step_index) ||
      typeof c.last_epoch !== "number" ||
      !Number.isInteger(c.last_epoch) ||
      typeof c.last_model !== "string" ||
      c.last_model.length === 0 ||
      typeof c.last_total_tokens !== "number" ||
      !Number.isFinite(c.last_total_tokens) ||
      typeof c.last_settings_hash !== "string" ||
      c.last_settings_hash.length === 0 ||
      typeof c.updated_epoch !== "number" ||
      !Number.isInteger(c.updated_epoch)
    ) {
      throw new Error(
        `State file ${statePath} has malformed cursor for conversation "${cid}"`,
      );
    }
    conversations[cid] = {
      last_step_index: c.last_step_index,
      last_epoch: c.last_epoch,
      last_model: c.last_model,
      last_total_tokens: c.last_total_tokens,
      last_settings_hash: c.last_settings_hash,
      updated_epoch: c.updated_epoch,
    };
  }
  return { version: 1, conversations };
}

/**
 * Reads the per-conversation state file, returning an empty v1 state if ENOENT.
 * @param {string} statePath
 */
function readStateFile(statePath) {
  let raw;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "ENOENT"
    ) {
      return {
        state: /** @type {ReturnType<typeof validateState>} */ ({
          version: 1,
          conversations: {},
        }),
        existed: false,
      };
    }
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in state file ${statePath}: ${msg}`);
  }
  return { state: validateState(parsed, statePath), existed: true };
}

/**
 * Prunes conversations to at most MAX_CONVERSATIONS_TRACKED (64) by updated_epoch ascending.
 * @param {ReturnType<typeof validateState>} state
 */
function pruneConversations(state) {
  const keys = Object.keys(state.conversations);
  if (keys.length <= MAX_CONVERSATIONS_TRACKED) {
    return;
  }
  keys.sort((a, b) => {
    const entryA = state.conversations[a];
    const entryB = state.conversations[b];
    const diff = (entryA?.updated_epoch ?? 0) - (entryB?.updated_epoch ?? 0);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  const toRemove = keys.length - MAX_CONVERSATIONS_TRACKED;
  for (let i = 0; i < toRemove; i += 1) {
    const key = keys[i];
    if (key !== undefined) {
      delete state.conversations[key];
    }
  }
}

/**
 * Atomically persists the state file via temp file + rename.
 * @param {string} statePath
 * @param {ReturnType<typeof validateState>} state
 */
function writeStateFileAtomic(statePath, state) {
  const dir = path.dirname(statePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(statePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, statePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Re-acquires the state lock and merges reached cursors monotonically into state.json.
 * Existing cursors that are already ahead are never regressed.
 * @param {string} statePath
 * @param {Map<string, {
 *   last_step_index: number,
 *   last_epoch: number,
 *   last_model: string,
 *   last_total_tokens: number,
 *   last_settings_hash: string,
 *   updated_epoch: number,
 * }>} reachedCursors
 */
function commitCursorsMonotonic(statePath, reachedCursors) {
  if (reachedCursors.size === 0) {
    return;
  }
  const lockPath = `${statePath}.lock`;
  const lockIdentity = acquireStateLock(lockPath);
  try {
    const { state } = readStateFile(statePath);
    let mutated = false;
    for (const [cid, candidate] of reachedCursors) {
      const existing = state.conversations[cid];
      if (!existing || candidate.last_step_index > existing.last_step_index) {
        state.conversations[cid] = candidate;
        mutated = true;
      }
    }
    if (mutated) {
      pruneConversations(state);
      writeStateFileAtomic(statePath, state);
    }
  } finally {
    releaseStateLock(lockPath, lockIdentity);
  }
}

/**
 * Reads at most MAX_STDIN_BYTES (64 KiB) from stdin as UTF-8 when stdin is not a TTY.
 * Stops reading and throws if stdin exceeds MAX_STDIN_BYTES.
 * @returns {Promise<string>}
 */
async function readStdinText() {
  if (process.stdin.isTTY) {
    return "";
  }
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_STDIN_BYTES) {
      process.stdin.on("error", () => {});
      process.stdin.destroy();
      throw new Error(`Stop hook stdin exceeded ${MAX_STDIN_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Extracts `transcriptPath` and optional `conversationId` from a Stop hook stdin JSON payload.
 * @param {string} stdinText
 * @returns {{ transcriptPath: string, conversationId: string | null }}
 */
function extractStopHookInput(stdinText) {
  const trimmed = stdinText.trim();
  if (trimmed.length === 0) {
    throw new Error(
      "Missing transcript path: pass a path argument or Stop hook JSON on stdin",
    );
  }
  let payload;
  try {
    payload = JSON.parse(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid Stop hook JSON on stdin: ${msg}`);
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.transcriptPath !== "string" ||
    payload.transcriptPath.length === 0
  ) {
    throw new Error(
      "Stop hook stdin payload must contain a non-empty string transcriptPath",
    );
  }
  const conversationId =
    typeof payload.conversationId === "string" &&
    payload.conversationId.length > 0
      ? payload.conversationId
      : null;
  return { transcriptPath: payload.transcriptPath, conversationId };
}

/**
 * Resolves the agy home directory (AGY_HOME_DIR env override or os.homedir()).
 * @returns {string}
 */
function getAgyHomeDir() {
  const fromEnv = process.env.AGY_HOME_DIR;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  return os.homedir();
}

/**
 * Discovers fresh agy transcripts under `<home>/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl`.
 * Returns at most MAX_CONVERSATIONS_TRACKED (64) latest conversations ordered by mtimeMs ascending.
 * @param {number} nowMs
 * @returns {Array<{ conversationId: string, transcriptPath: string, mtimeMs: number }>}
 */
function discoverFreshTranscripts(nowMs) {
  const brainDir = path.join(
    getAgyHomeDir(),
    ".gemini",
    "antigravity-cli",
    "brain",
  );
  let entries;
  try {
    entries = readdirSync(brainDir, { withFileTypes: true });
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "ENOENT"
    ) {
      return [];
    }
    throw err;
  }

  const minMtimeMs = nowMs - MAX_GAP_SECONDS * 1000;
  const maxMtimeMs = nowMs + MAX_FUTURE_SKEW_SECONDS * 1000;
  /** @type {Array<{ conversationId: string, transcriptPath: string, mtimeMs: number }>} */
  const candidates = [];

  for (const entry of entries) {
    if (!isLowercaseUuid(entry.name)) {
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const transcriptPath = path.join(
      brainDir,
      entry.name,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    let st;
    try {
      st = statSync(transcriptPath);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      continue;
    }
    if (st.mtimeMs < minMtimeMs || st.mtimeMs > maxMtimeMs) {
      continue;
    }
    candidates.push({
      conversationId: entry.name,
      transcriptPath,
      mtimeMs: st.mtimeMs,
    });
  }

  candidates.sort((a, b) =>
    a.mtimeMs !== b.mtimeMs
      ? a.mtimeMs - b.mtimeMs
      : a.conversationId.localeCompare(b.conversationId),
  );
  if (candidates.length > MAX_CONVERSATIONS_TRACKED) {
    return candidates.slice(-MAX_CONVERSATIONS_TRACKED);
  }
  return candidates;
}

/**
 * Parses CLI arguments strictly (fail-fast on unknown flags, mode conflicts, or missing values).
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {"default" | "hook" | "send" | "dry-run" | "read-only" | "record" | "help"} */
  let mode = "default";
  let modeExplicit = false;
  let transcriptPath = null;
  let conversationId = null;
  let url = null;
  let settingsHash = null;
  /** @type {number | null} */
  let nowEpoch = null;
  /** @type {string | null} */
  let gapRaw = null;
  let hitFlag = false;
  let missFlag = false;
  /** @type {string | null} */
  let inputTokensRaw = null;
  /** @type {string | null} */
  let cacheReadTokensRaw = null;
  let detachFlag = false;
  /** @type {Record<string, string>} */
  const weatherParams = {};

  /**
   * @param {"hook" | "send" | "dry-run" | "read-only" | "record" | "help"} nextMode
   * @param {string} flag
   */
  function setMode(nextMode, flag) {
    if (modeExplicit) {
      throw new Error(`Conflicting mode flag: ${flag}`);
    }
    mode = nextMode;
    modeExplicit = true;
  }

  function requireValue(flag, idx) {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      setMode("help", arg);
    } else if (arg === "--hook") {
      setMode("hook", arg);
    } else if (arg === "--send") {
      setMode("send", arg);
    } else if (arg === "--record") {
      setMode("record", arg);
    } else if (arg === "--dry-run") {
      setMode("dry-run", arg);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--") && next !== "-h") {
        if (transcriptPath !== null) {
          throw new Error(`Unexpected positional argument: ${next}`);
        }
        transcriptPath = next;
        i += 1;
      }
    } else if (arg === "--read-only") {
      setMode("read-only", arg);
    } else if (arg === "--transcript") {
      transcriptPath = requireValue(arg, i);
      i += 1;
    } else if (arg === "--conversation-id") {
      conversationId = requireValue(arg, i);
      i += 1;
    } else if (arg === "--url") {
      url = requireValue(arg, i);
      i += 1;
    } else if (arg === "--settings-hash") {
      settingsHash = requireValue(arg, i);
      i += 1;
    } else if (arg === "--now-epoch") {
      nowEpoch = parseStrictIntArg(requireValue(arg, i), arg, 0);
      i += 1;
    } else if (arg === "--gap") {
      gapRaw = requireValue(arg, i);
      i += 1;
    } else if (arg === "--hit") {
      hitFlag = true;
    } else if (arg === "--miss") {
      missFlag = true;
    } else if (arg === "--input-tokens") {
      inputTokensRaw = requireValue(arg, i);
      i += 1;
    } else if (arg === "--cache-read-tokens") {
      cacheReadTokensRaw = requireValue(arg, i);
      i += 1;
    } else if (arg === "--detach") {
      detachFlag = true;
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (WEATHER_QUERY_KEYS.includes(key)) {
        weatherParams[key] = requireValue(arg, i);
        i += 1;
      } else {
        throw new Error(`Unknown option: ${arg}`);
      }
    } else if (transcriptPath === null) {
      transcriptPath = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  return {
    mode,
    transcriptPath,
    conversationId,
    url,
    settingsHash,
    nowEpoch,
    gapRaw,
    hitFlag,
    missFlag,
    inputTokensRaw,
    cacheReadTokensRaw,
    detachFlag,
    weatherParams,
  };
}

/**
 * Fetches GET <endpoint>/api/v1/weather and returns WeatherSnapshot JSON.
 * @param {string} endpointUrl
 * @param {ReturnType<typeof validateWeatherQueryParams>} validatedQuery
 * @returns {Promise<Record<string, unknown>>}
 */
export async function fetchWeatherSnapshot(endpointUrl, validatedQuery) {
  const weatherUrl = new URL(`${endpointUrl}/api/v1/weather`);
  if (validatedQuery.resolution_minutes !== undefined) {
    weatherUrl.searchParams.set(
      "resolution",
      String(validatedQuery.resolution_minutes),
    );
  }
  if (validatedQuery.window_minutes !== undefined) {
    weatherUrl.searchParams.set(
      "window",
      String(validatedQuery.window_minutes),
    );
  }
  if (validatedQuery.model !== undefined) {
    weatherUrl.searchParams.set("model", validatedQuery.model);
  }
  if (validatedQuery.region !== undefined) {
    weatherUrl.searchParams.set("region", validatedQuery.region);
  }
  if (validatedQuery.route !== undefined) {
    weatherUrl.searchParams.set("route", validatedQuery.route);
  }
  const response = await fetch(weatherUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(WEATHER_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`GET ${weatherUrl} failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`GET ${weatherUrl} returned invalid JSON snapshot`);
  }
  return /** @type {Record<string, unknown>} */ (data);
}

/**
 * Evaluates transcript locally without modifying state and prints all pair evaluations as JSON.
 * @param {string} transcriptPath
 * @param {string | null} cliConversationId
 * @param {string | null} cliSettingsHash
 * @param {number | null} cliNowEpoch
 */
function runDryRun(
  transcriptPath,
  cliConversationId,
  cliSettingsHash,
  cliNowEpoch,
) {
  const conversationId = resolveConversationId({
    transcriptPath,
    explicitId: cliConversationId,
    required: false,
  });
  let cursor = null;
  if (conversationId !== null) {
    const { state } = readStateFile(getStateFilePath());
    cursor = state.conversations[conversationId] ?? null;
  }
  const currentSettingsHash = computeLocalSettingsHash({
    override: cliSettingsHash,
  });
  const scan = scanTranscriptTail(transcriptPath);
  const nowEpoch = cliNowEpoch ?? Math.floor(Date.now() / 1000);
  const { evaluations, observations } = evaluateTranscriptPairs(scan, {
    cursor,
    currentSettingsHash,
    nowEpoch,
  });

  const output = {
    conversation_id: conversationId,
    bytes_read: scan.bytesRead,
    accepted_count: observations.length,
    filtered_count: evaluations.length - observations.length,
    evaluations,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

/**
 * Groups a conversation's step plan into batches of at most MAX_BATCH_OBSERVATIONS (64),
 * tracking the leading excluded cursor and the cursor reached after each accepted chunk.
 * @param {ReturnType<typeof evaluateTranscriptPairs>["plan"]} plan
 */
function buildPlanChunks(plan) {
  /** @type {ReturnType<typeof evaluateTranscriptPairs>["plan"][number]["cursor"] | null} */
  let leadingCursor = null;
  /** @type {Array<{
   *   observations: Array<NonNullable<ReturnType<typeof evaluateTranscriptPairs>["plan"][number]["observation"]>>,
   *   cursorAfterChunk: ReturnType<typeof evaluateTranscriptPairs>["plan"][number]["cursor"],
   * }>} */
  const chunks = [];
  /** @type {Array<NonNullable<ReturnType<typeof evaluateTranscriptPairs>["plan"][number]["observation"]>>} */
  let currentObs = [];
  /** @type {ReturnType<typeof evaluateTranscriptPairs>["plan"][number]["cursor"] | null} */
  let currentCursor = null;

  for (const step of plan) {
    if (step.observation === null) {
      if (chunks.length === 0 && currentObs.length === 0) {
        leadingCursor = step.cursor;
      } else if (currentObs.length > 0) {
        currentCursor = step.cursor;
      } else {
        const prevChunk = chunks[chunks.length - 1];
        if (prevChunk !== undefined) {
          prevChunk.cursorAfterChunk = step.cursor;
        }
      }
      continue;
    }
    if (currentObs.length >= MAX_BATCH_OBSERVATIONS && currentCursor !== null) {
      chunks.push({
        observations: currentObs,
        cursorAfterChunk: currentCursor,
      });
      currentObs = [];
      currentCursor = null;
    }
    currentObs.push(step.observation);
    currentCursor = step.cursor;
  }

  if (currentObs.length > 0 && currentCursor !== null) {
    chunks.push({
      observations: currentObs,
      cursorAfterChunk: currentCursor,
    });
  }

  return { leadingCursor, chunks };
}

/**
 * Sends a batch of observations (`{ observations: [...] }`) fail-open on network/HTTP errors.
 * @param {string} endpointUrl
 * @param {unknown[]} observations
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function postObservationsBatchFailOpen(
  endpointUrl,
  observations,
  timeoutMs,
) {
  try {
    const response = await fetch(`${endpointUrl}/api/v1/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ observations }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Sends the final batch of observations together with weather query in one round-trip
 * and returns `body.snapshot` (WeatherSnapshot). Throws on HTTP/network/schema error.
 * @param {string} endpointUrl
 * @param {unknown[]} observations
 * @param {ReturnType<typeof validateWeatherQueryParams>} query
 * @returns {Promise<Record<string, unknown>>}
 */
async function postObservationsBatchAndFetchSnapshot(
  endpointUrl,
  observations,
  query,
) {
  const postUrl = `${endpointUrl}/api/v1/observations`;
  const response = await fetch(postUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ observations, query }),
    redirect: "error",
    signal: AbortSignal.timeout(WEATHER_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`POST ${postUrl} failed with HTTP ${response.status}`);
  }
  const body = await response.json();
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !("snapshot" in body) ||
    !body.snapshot ||
    typeof body.snapshot !== "object" ||
    Array.isArray(body.snapshot)
  ) {
    throw new Error(
      `POST ${postUrl} response did not contain a valid "snapshot" object`,
    );
  }
  return /** @type {Record<string, unknown>} */ (body.snapshot);
}

/**
 * Validates CLI arguments for `--record` mode before any network call or spawn.
 * @param {ReturnType<typeof parseArgs>} args
 * @returns {{
 *   model: string,
 *   gap_seconds: number,
 *   route?: string,
 *   cache_hit?: boolean,
 *   input_tokens?: number,
 *   cache_read_tokens?: number,
 * }}
 */
export function buildRecordObservation(args) {
  if (args.transcriptPath !== null) {
    throw new Error(
      "--transcript / positional path is not supported with --record",
    );
  }
  if (args.conversationId !== null) {
    throw new Error("--conversation-id is not supported with --record");
  }
  if (args.weatherParams.resolution !== undefined) {
    throw new Error("--resolution is not supported with --record");
  }
  if (args.weatherParams.window !== undefined) {
    throw new Error("--window is not supported with --record");
  }
  if (args.weatherParams.region !== undefined) {
    throw new Error("--region is not supported with --record");
  }
  if (args.weatherParams.model === undefined) {
    throw new Error("--record requires --model <name>");
  }
  const model = normalizeBaseModel(args.weatherParams.model);
  if (model === null) {
    throw new Error(
      `Invalid --model (must match /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/): ${args.weatherParams.model}`,
    );
  }
  if (args.gapRaw === null) {
    throw new Error("--record requires --gap <0..3600>");
  }
  const gap_seconds = parseStrictIntArg(
    args.gapRaw,
    "--gap",
    0,
    MAX_GAP_SECONDS,
  );

  let route;
  if (args.weatherParams.route !== undefined) {
    if (!ROUTE_RE.test(args.weatherParams.route)) {
      throw new Error(
        `Invalid --route (must match /^[a-z0-9][a-z0-9._-]{1,31}$/): ${args.weatherParams.route}`,
      );
    }
    route = args.weatherParams.route;
  }

  const hasBool = args.hitFlag || args.missFlag;
  const hasTokens =
    args.inputTokensRaw !== null || args.cacheReadTokensRaw !== null;

  if (args.hitFlag && args.missFlag) {
    throw new Error("Cannot specify both --hit and --miss");
  }
  if (hasBool && hasTokens) {
    throw new Error(
      "Cannot combine --hit/--miss with --input-tokens/--cache-read-tokens",
    );
  }
  if (!hasBool && !hasTokens) {
    throw new Error(
      "--record requires --hit, --miss, or both --input-tokens and --cache-read-tokens",
    );
  }

  if (hasTokens) {
    if (args.inputTokensRaw === null || args.cacheReadTokensRaw === null) {
      throw new Error(
        "--input-tokens and --cache-read-tokens must both be provided",
      );
    }
    const input_tokens = parseStrictIntArg(
      args.inputTokensRaw,
      "--input-tokens",
      0,
    );
    const cache_read_tokens = parseStrictIntArg(
      args.cacheReadTokensRaw,
      "--cache-read-tokens",
      0,
    );
    if (input_tokens + cache_read_tokens <= 0) {
      throw new Error(
        "Total tokens (--input-tokens + --cache-read-tokens) must be > 0",
      );
    }
    return route !== undefined
      ? { model, route, gap_seconds, input_tokens, cache_read_tokens }
      : { model, gap_seconds, input_tokens, cache_read_tokens };
  }

  return route !== undefined
    ? { model, route, gap_seconds, cache_hit: args.hitFlag }
    : { model, gap_seconds, cache_hit: args.hitFlag };
}

/**
 * Spawns a detached synchronous `--record` child process and exits immediately.
 * @param {ReturnType<typeof buildRecordObservation>} observation
 * @param {string} endpointUrl
 */
function runRecordDetach(observation, endpointUrl) {
  const scriptPath = fileURLToPath(import.meta.url);
  const childArgs = [
    scriptPath,
    "--record",
    "--model",
    observation.model,
    "--gap",
    String(observation.gap_seconds),
    "--url",
    endpointUrl,
  ];
  if (observation.route !== undefined) {
    childArgs.push("--route", observation.route);
  }
  if (observation.cache_hit !== undefined) {
    childArgs.push(observation.cache_hit ? "--hit" : "--miss");
  } else {
    childArgs.push(
      "--input-tokens",
      String(observation.input_tokens),
      "--cache-read-tokens",
      String(observation.cache_read_tokens),
    );
  }
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: "ignore",
    env: process.env,
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
}

/**
 * Synchronously POSTs one observation via `--record` and returns the response JSON.
 * @param {string} endpointUrl
 * @param {ReturnType<typeof buildRecordObservation>} observation
 * @returns {Promise<Record<string, unknown>>}
 */
export async function postRecordObservation(endpointUrl, observation) {
  const postUrl = `${endpointUrl}/api/v1/observations`;
  const response = await fetch(postUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ observation }),
    redirect: "error",
    signal: AbortSignal.timeout(WEATHER_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`POST ${postUrl} failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`POST ${postUrl} returned invalid JSON response`);
  }
  return /** @type {Record<string, unknown>} */ (data);
}

/**
 * Default mode (when no mode flag is passed):
 * - Does not read stdin.
 * - Evaluates explicit transcript (fail-fast) or auto-discovered fresh transcripts (per-conversation error isolation).
 * - Sends observations in batches (max 64 per chunk) after releasing the state lock, committing reached cursors
 *   monotonically only after HTTP 2xx acceptance.
 * - Sends the final batch with `{ observations, query }` to receive `WeatherSnapshot` in the same response,
 *   or fetches `GET /api/v1/weather` when no observation snapshot was returned.
 * @param {{
 *   endpointUrl: string,
 *   transcriptPath: string | null,
 *   conversationId: string | null,
 *   validatedQuery: ReturnType<typeof validateWeatherQueryParams>,
 * }} opts
 */
export async function runDefaultMode(opts) {
  const { endpointUrl, transcriptPath, conversationId, validatedQuery } = opts;
  const nowMs = Date.now();
  const nowEpoch = Math.floor(nowMs / 1000);

  /** @type {Array<{ conversationId: string, transcriptPath: string }>} */
  let targets;
  if (transcriptPath !== null) {
    const resolvedId = resolveConversationId({
      transcriptPath,
      explicitId: conversationId,
      required: true,
    });
    if (resolvedId === null) {
      throw new Error("Failed to resolve conversation UUID");
    }
    targets = [{ conversationId: resolvedId, transcriptPath }];
  } else {
    targets = discoverFreshTranscripts(nowMs);
  }

  /** @type {Array<{
   *   conversationId: string,
   *   leadingCursor: ReturnType<typeof buildPlanChunks>["leadingCursor"],
   *   chunks: ReturnType<typeof buildPlanChunks>["chunks"],
   * }>} */
  const conversationBatches = [];
  const statePath = getStateFilePath();

  if (targets.length > 0) {
    const currentSettingsHash = computeLocalSettingsHash();
    /** @type {Array<{ conversationId: string, scan: ReturnType<typeof scanTranscriptTail> }>} */
    const scannedTargets = [];
    for (const target of targets) {
      try {
        scannedTargets.push({
          conversationId: target.conversationId,
          scan: scanTranscriptTail(target.transcriptPath),
        });
      } catch (err) {
        if (transcriptPath !== null) {
          throw err;
        }
        // Isolate malformed or unreadable transcripts to that conversation during auto-discovery
      }
    }

    if (scannedTargets.length > 0) {
      const lockPath = `${statePath}.lock`;
      const lockIdentity = acquireStateLock(lockPath);
      try {
        const { state } = readStateFile(statePath);
        for (const item of scannedTargets) {
          const cursor = state.conversations[item.conversationId] ?? null;
          const result = evaluateTranscriptPairs(item.scan, {
            cursor,
            currentSettingsHash,
            nowEpoch,
          });
          if (result.plan.length > 0) {
            const { leadingCursor, chunks } = buildPlanChunks(result.plan);
            conversationBatches.push({
              conversationId: item.conversationId,
              leadingCursor,
              chunks,
            });
          }
        }
      } finally {
        releaseStateLock(lockPath, lockIdentity);
      }
    }
  }

  let finalConvIdx = -1;
  let finalChunkIdx = -1;
  for (let cIdx = 0; cIdx < conversationBatches.length; cIdx += 1) {
    const convBatch = conversationBatches[cIdx];
    if (convBatch && convBatch.chunks.length > 0) {
      finalConvIdx = cIdx;
      finalChunkIdx = convBatch.chunks.length - 1;
    }
  }

  /** @type {Map<string, ReturnType<typeof evaluateTranscriptPairs>["plan"][number]["cursor"]>} */
  const reachedCursors = new Map();

  if (finalConvIdx === -1) {
    for (const convBatch of conversationBatches) {
      if (convBatch.leadingCursor !== null) {
        reachedCursors.set(convBatch.conversationId, convBatch.leadingCursor);
      }
    }
    commitCursorsMonotonic(statePath, reachedCursors);
    return await fetchWeatherSnapshot(endpointUrl, validatedQuery);
  }

  /** @type {Record<string, unknown> | null} */
  let snapshot = null;
  /** @type {unknown} */
  let snapshotError = null;

  try {
    for (let cIdx = 0; cIdx < conversationBatches.length; cIdx += 1) {
      const convBatch = conversationBatches[cIdx];
      if (!convBatch) {
        continue;
      }
      let reachedCursor = convBatch.leadingCursor;
      for (let chIdx = 0; chIdx < convBatch.chunks.length; chIdx += 1) {
        const chunk = convBatch.chunks[chIdx];
        if (!chunk) {
          continue;
        }
        if (cIdx === finalConvIdx && chIdx === finalChunkIdx) {
          try {
            snapshot = await postObservationsBatchAndFetchSnapshot(
              endpointUrl,
              chunk.observations,
              validatedQuery,
            );
            reachedCursor = chunk.cursorAfterChunk;
          } catch (err) {
            snapshotError = err;
            break;
          }
        } else {
          const ok = await postObservationsBatchFailOpen(
            endpointUrl,
            chunk.observations,
            WEATHER_HTTP_TIMEOUT_MS,
          );
          if (!ok) {
            break;
          }
          reachedCursor = chunk.cursorAfterChunk;
        }
      }
      if (reachedCursor !== null) {
        reachedCursors.set(convBatch.conversationId, reachedCursor);
      }
    }
  } finally {
    commitCursorsMonotonic(statePath, reachedCursors);
  }

  if (snapshotError !== null) {
    throw snapshotError;
  }
  if (snapshot !== null) {
    return snapshot;
  }
  return await fetchWeatherSnapshot(endpointUrl, validatedQuery);
}

/**
 * Evaluates unprocessed pairs for a conversation under state lock, releases the lock,
 * sends accepted observations in batches (max 64) with 3s timeout, and monotonically persists
 * only the cursor reached through HTTP 2xx responses (stopping on first failure).
 * @param {string} transcriptPath
 * @param {string} conversationId
 * @param {string} endpointUrl
 */
export async function runSend(transcriptPath, conversationId, endpointUrl) {
  const statePath = getStateFilePath();
  const lockPath = `${statePath}.lock`;
  const scan = scanTranscriptTail(transcriptPath);
  const currentSettingsHash = computeLocalSettingsHash();
  const nowEpoch = Math.floor(Date.now() / 1000);

  /** @type {ReturnType<typeof evaluateTranscriptPairs>["plan"]} */
  let plan = [];

  const lockIdentity = acquireStateLock(lockPath);
  try {
    const { state } = readStateFile(statePath);
    const cursor = state.conversations[conversationId] ?? null;
    const result = evaluateTranscriptPairs(scan, {
      cursor,
      currentSettingsHash,
      nowEpoch,
    });
    plan = result.plan;
  } finally {
    releaseStateLock(lockPath, lockIdentity);
  }

  const { leadingCursor, chunks } = buildPlanChunks(plan);
  let reachedCursor = leadingCursor;
  for (const chunk of chunks) {
    const ok = await postObservationsBatchFailOpen(
      endpointUrl,
      chunk.observations,
      SEND_HTTP_TIMEOUT_MS,
    );
    if (!ok) {
      break;
    }
    reachedCursor = chunk.cursorAfterChunk;
  }

  if (reachedCursor !== null) {
    commitCursorsMonotonic(
      statePath,
      new Map([[conversationId, reachedCursor]]),
    );
  }
}

/**
 * Spawns a detached `--send` child process without blocking agy.
 * @param {string} transcriptPath
 * @param {string} conversationId
 * @param {string} endpointUrl
 */
function runDetach(transcriptPath, conversationId, endpointUrl) {
  const scriptPath = fileURLToPath(import.meta.url);
  const childArgs = [
    scriptPath,
    "--send",
    "--transcript",
    transcriptPath,
    "--conversation-id",
    conversationId,
    "--url",
    endpointUrl,
  ];
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: "ignore",
    env: process.env,
    windowsHide: true,
  });
  child.on("error", () => {});
  child.unref();
}

/**
 * Executes Stop hook mode. Any runtime error (missing/corrupt config, invalid stdin,
 * missing UUID, spawn error) is caught so stdout always emits `{}\n` and exits 0.
 * @param {ReturnType<typeof parseArgs>} args
 */
async function runHook(args) {
  try {
    const endpointUrl = resolveEndpointUrl(args.url);
    let transcriptPath = args.transcriptPath;
    let hookConversationId = null;

    if (transcriptPath === null) {
      const hookInput = extractStopHookInput(await readStdinText());
      transcriptPath = hookInput.transcriptPath;
      hookConversationId = hookInput.conversationId;
    }

    const conversationId = resolveConversationId({
      transcriptPath,
      explicitId: args.conversationId,
      hookConversationId,
      required: true,
    });
    if (conversationId === null) {
      return;
    }

    runDetach(transcriptPath, conversationId, endpointUrl);
  } catch {
    // Stop hook absorbs runtime errors and exits 0 with {}
  } finally {
    process.stdout.write("{}\n");
  }
}

/**
 * CLI entrypoint logic.
 * @param {string[]} [argv]
 */
export async function runMain(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  if (args.mode === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (args.settingsHash !== null && args.mode !== "dry-run") {
    throw new Error("--settings-hash is only supported with --dry-run");
  }

  if (args.nowEpoch !== null && args.mode !== "dry-run") {
    throw new Error("--now-epoch is only supported with --dry-run");
  }

  const hasRecordFlags =
    args.gapRaw !== null ||
    args.hitFlag ||
    args.missFlag ||
    args.inputTokensRaw !== null ||
    args.cacheReadTokensRaw !== null ||
    args.detachFlag;
  if (hasRecordFlags && args.mode !== "record") {
    throw new Error(
      "--gap, --hit, --miss, --input-tokens, --cache-read-tokens, and --detach are only supported with --record",
    );
  }

  if (args.mode === "record") {
    const observation = buildRecordObservation(args);
    const endpointUrl = resolveEndpointUrl(args.url);
    if (args.detachFlag) {
      runRecordDetach(observation, endpointUrl);
      return;
    }
    const data = await postRecordObservation(endpointUrl, observation);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  const validatedQuery = validateWeatherQueryParams(args.weatherParams);

  if (args.mode === "hook") {
    await runHook(args);
    return;
  }

  if (args.mode === "read-only") {
    const endpointUrl = resolveEndpointUrl(args.url);
    const data = await fetchWeatherSnapshot(endpointUrl, validatedQuery);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  if (args.mode === "dry-run") {
    if (!args.transcriptPath) {
      throw new Error("--dry-run requires a transcript path");
    }
    runDryRun(
      args.transcriptPath,
      args.conversationId,
      args.settingsHash,
      args.nowEpoch,
    );
    return;
  }

  const endpointUrl = resolveEndpointUrl(args.url);

  if (args.mode === "default") {
    const snapshot = await runDefaultMode({
      endpointUrl,
      transcriptPath: args.transcriptPath,
      conversationId: args.conversationId,
      validatedQuery,
    });
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    return;
  }

  // args.mode === "send"
  if (!args.transcriptPath) {
    throw new Error("--send requires --transcript <path>");
  }
  const conversationId = resolveConversationId({
    transcriptPath: args.transcriptPath,
    explicitId: args.conversationId,
    required: true,
  });
  if (conversationId === null) {
    throw new Error("Failed to resolve conversation UUID");
  }
  await runSend(args.transcriptPath, conversationId, endpointUrl);
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  realpathSync(process.argv[1]) ===
    realpathSync(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runMain().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`embercline-hook: ${msg}\n`);
    process.exit(1);
  });
}
