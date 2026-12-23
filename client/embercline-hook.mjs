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
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeLocalSettingsHash,
  evaluateTranscriptPairs,
  isLowercaseUuid,
  isProcessedResponse,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_GAP_SECONDS,
  normalizeBaseModel,
  normalizeEndpointUrl,
  observationAgeSeconds,
  parseStrictIntArg,
  ROUTE_RE,
  resolveConversationId,
  scanTranscript,
  validateWeatherQueryParams,
} from "./filter.mjs";

const HTTP_TIMEOUT_MS = 5000;
export const MAX_BATCH_OBSERVATIONS = 64;
const MAX_PRINTED_ERRORS = 5;
const LOCK_ACQUIRE_DEADLINE_MS = 10000;
const LOCK_BACKOFF_INITIAL_MS = 50;
const LOCK_BACKOFF_MAX_MS = 400;
export const LOCK_STALE_TTL_MS = 60_000;
export const MAX_STDIN_BYTES = 65_536;
const RECORD_STATUS_BASENAME = "record-status.json";
const WEATHER_QUERY_KEYS = [
  "resolution",
  "window",
  "model",
  "region",
  "route",
  "gap",
];
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const HELP_TEXT = [
  "Usage:",
  "  node embercline-hook.mjs [options] [transcript_path]",
  "  node embercline-hook.mjs --record --model <name> --gap <0..3600> (--hit | --miss | --previous-total-input-tokens <int> --total-input-tokens <int> --cache-read-tokens <int>) [--route <slug>] [--url <url>] [--detach | --test-send]",
  "",
  "Modes:",
  "  (default)        Reads recent agy transcripts (within 60m, or --transcript),",
  "                   sends unsent observations in batches (up to 64) via POST",
  "                   /api/v1/observations, advances cursors in state.json after",
  "                   HTTP 2xx, records the last send result there, and prints",
  "                   WeatherSnapshot JSON (uses GET /api/v1/weather when 0",
  "                   observations are pending). Does not read stdin.",
  "  --record         Sends one observation via POST /api/v1/observations and",
  "                   prints response JSON to stdout (or exits 0 immediately",
  "                   after spawning a detached child when --detach is set).",
  "                   Saves the send result, without the observation, to",
  "                   record-status.json (not with --test-send); see --status.",
  "  --read-only      Fetches WeatherSnapshot JSON via GET /api/v1/weather only.",
  "                   Does not read transcripts or read/write state.json.",
  "  --dry-run        Without a path: prints the observation batches the default mode",
  "                   would send now, as JSON. Accepts --url and --now-epoch. No",
  "                   network requests; does not write files.",
  "  --dry-run <path> With a path: prints whether each unprocessed step of that one",
  "                   transcript is accepted, and the reason if not, as JSON. No",
  "                   network requests; does not modify state.json.",
  "  --status         Prints endpoint, Stop hook registration, last send result,",
  "                   last --record result, and counts for recent transcripts as",
  "                   JSON. No network requests; does not write files.",
  "                   last_record: result of the last --record, including --detach;",
  "                   null if there is none. ok_epoch is the last success.",
  "                   sent_steps: steps of the last 60m up to the saved cursor, except",
  "                   excluded ones (settings_hash_changed cannot be told apart later",
  "                   and is included).",
  "  --hook           Stop hook entrypoint: reads hook JSON from stdin, spawns a",
  "                   detached --send child, prints {}, and exits 0.",
  "  --send           Sends unsent observations for --transcript in batches (up to",
  "                   64) via POST /api/v1/observations, advances the cursor in",
  "                   state.json after HTTP 2xx, and records the last send result.",
  "  -h, --help       Show this help and exit 0 without network or state access.",
  "",
  "Options:",
  "  --url <url>                    Server base URL (overrides EMBERCLINE_URL / config.json)",
  "  --transcript <path>            Target transcript.jsonl path",
  "  --conversation-id <uuid>       Lowercase conversation UUID override",
  "  --resolution <1..10>           Elapsed-time bucket size in minutes (query)",
  "  --window <5..60>               Aggregation window in minutes (query)",
  "  --model <name>                 Base model name (query or --record)",
  "  --region <APAC|NAM|EUR|OTHER|self>  Region filter (query); self is the region this connection comes from",
  "  --route <name>                 Route slug (query or --record)",
  "  --gap <0..3600>                Elapsed seconds since previous turn (query: only the bucket containing it; --record: observed value)",
  "  --hit                          Record cache_hit=true (--record)",
  "  --miss                         Record cache_hit=false (--record)",
  "  --previous-total-input-tokens <int>  Total input token count of the previous turn, including cache reads and cache writes (--record)",
  "  --total-input-tokens <int>     Total input token count of this turn, including cache reads and cache writes; at least the previous turn's (--record)",
  "  --cache-read-tokens <int>      Cache-read input token count of this turn (--record)",
  "  --detach                       Send asynchronously in a detached process (--record)",
  "  --test-send                    Send the observation to the server, which validates and returns its interpretation without recording it (--record)",
  "  --settings-hash <hash>         Settings hash override (--dry-run <path> only)",
  "  --now-epoch <sec>              Reference Unix epoch seconds (--dry-run only)",
  "",
  "Paths:",
  "  1. ~/.local/share/embercline/{filter.mjs,embercline-hook.mjs,install.sh}  (EMBERCLINE_INSTALL_DIR)",
  "  2. ~/.config/embercline/config.json                                       (EMBERCLINE_CONFIG_FILE)",
  "  3. ~/.gemini/config/hooks.json                                            (AGY_HOOKS_FILE, skipped with --no-hook)",
  "  4. ~/.local/state/embercline/state.json                                   (EMBERCLINE_STATE_FILE, kept if valid)",
  "  5. ~/.local/state/embercline/record-status.json                           (same directory as state.json, written by --record, kept if valid)",
  "",
  "Uninstall:",
  "  sh ~/.local/share/embercline/install.sh --uninstall",
  "  (or remove the 5 paths and hooks.embercline in hooks.json manually)",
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
 * The file with the last `--record` result, in the same directory as the state file.
 * @param {string} statePath
 * @returns {string}
 */
function recordStatusPathFor(statePath) {
  if (path.basename(statePath).toLowerCase() === RECORD_STATUS_BASENAME) {
    throw new Error(
      `EMBERCLINE_STATE_FILE must not be named ${RECORD_STATUS_BASENAME}: ${statePath}`,
    );
  }
  return path.join(path.dirname(statePath), RECORD_STATUS_BASENAME);
}

/**
 * @returns {string}
 */
function getHooksFilePath() {
  const fromEnv = process.env.AGY_HOOKS_FILE;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  return path.join(os.homedir(), ".gemini", "config", "hooks.json");
}

/**
 * Looks up the endpoint URL from CLI flag, EMBERCLINE_URL env, or config file.
 * Returns null if none of them is set; throws on invalid values.
 * @param {string | null} cliUrl
 * @returns {string | null}
 */
function findEndpointUrl(cliUrl) {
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
      return null;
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
 * Resolves the endpoint URL and fails fast if it is unset.
 * @param {string | null} cliUrl
 * @returns {string}
 */
function resolveEndpointUrl(cliUrl) {
  const endpointUrl = findEndpointUrl(cliUrl);
  if (endpointUrl === null) {
    throw new Error(
      `EMBERCLINE_URL is not set and config file was not found at ${getConfigFilePath()}`,
    );
  }
  return endpointUrl;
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
 * or its holder PID is dead or malformed. A lock its holder refreshed in the meantime is kept.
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
  if (
    currentStat !== null &&
    sameFile(currentStat, readStat) &&
    currentStat.mtimeMs === readStat.mtimeMs
  ) {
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
 * @typedef {{
 *   last_step_index: number,
 *   last_epoch: number,
 *   last_model: string,
 *   last_total_tokens: number,
 *   last_settings_hash: string,
 *   updated_epoch: number,
 * }} Cursor
 *
 * @typedef {{
 *   attempted_epoch: number,
 *   ok_epoch: number | null,
 *   result: "ok" | "http_error" | "network_error",
 *   http_status: number | null,
 *   sent_count: number,
 * }} LastSend
 *
 * @typedef {{
 *   version: 1,
 *   installed_epoch: number,
 *   last_send: LastSend | null,
 *   conversations: Record<string, Cursor>,
 * }} State
 */

/** The state file was read, but its contents are not a valid state. */
class StateFileError extends Error {}

/**
 * @param {string} statePath
 * @param {string} problem
 * @returns {StateFileError}
 */
function stateFileError(statePath, problem) {
  return new StateFileError(
    `State file ${statePath} ${problem}; re-run install.sh to recreate it`,
  );
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Picks the 5 fields of a send result, or returns null if one is missing or malformed.
 * @param {object} raw
 * @returns {LastSend | null}
 */
function parseSendResult(raw) {
  const { attempted_epoch, ok_epoch, result, http_status, sent_count } =
    /** @type {Record<string, unknown>} */ (raw);
  if (
    !isNonNegativeInt(attempted_epoch) ||
    !(ok_epoch === null || isNonNegativeInt(ok_epoch)) ||
    !(
      result === "ok" ||
      result === "http_error" ||
      result === "network_error"
    ) ||
    !(http_status === null || isNonNegativeInt(http_status)) ||
    (http_status === null) !== (result === "network_error") ||
    (result === "ok" && ok_epoch === null) ||
    !isNonNegativeInt(sent_count)
  ) {
    return null;
  }
  return { attempted_epoch, ok_epoch, result, http_status, sent_count };
}

/**
 * @param {unknown} raw
 * @param {string} statePath
 * @returns {LastSend | null}
 */
function validateLastSend(raw, statePath) {
  if (raw === null) {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw stateFileError(
      statePath,
      'must contain "last_send" (an object or null)',
    );
  }
  const lastSend = parseSendResult(raw);
  if (lastSend === null) {
    throw stateFileError(statePath, 'has a malformed "last_send"');
  }
  return lastSend;
}

/**
 * Validates version 1 state strictly (fail-fast).
 * @param {unknown} raw
 * @param {string} statePath
 * @returns {State}
 */
function validateState(raw, statePath) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw stateFileError(statePath, "must be a JSON object");
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.version !== 1) {
    throw stateFileError(
      statePath,
      `has unsupported version: ${String(obj.version)} (expected 1)`,
    );
  }
  const { installed_epoch } = obj;
  if (!isNonNegativeInt(installed_epoch)) {
    throw stateFileError(
      statePath,
      'must contain "installed_epoch" (a non-negative integer)',
    );
  }
  const last_send = validateLastSend(obj.last_send, statePath);
  if (
    !obj.conversations ||
    typeof obj.conversations !== "object" ||
    Array.isArray(obj.conversations)
  ) {
    throw stateFileError(statePath, 'must contain a "conversations" object');
  }
  /** @type {Record<string, Cursor>} */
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
      throw stateFileError(statePath, "has an invalid conversation entry");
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
      throw stateFileError(statePath, "has a malformed conversation cursor");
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
  return { version: 1, installed_epoch, last_send, conversations };
}

/**
 * @param {number} installedEpoch
 * @returns {State}
 */
function createEmptyState(installedEpoch) {
  return {
    version: 1,
    installed_epoch: installedEpoch,
    last_send: null,
    conversations: {},
  };
}

/**
 * Reads the state file, returning an empty v1 state with `installed_epoch` 0 if ENOENT.
 * @param {string} statePath
 * @returns {State}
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
      return createEmptyState(0);
    }
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw stateFileError(statePath, "is not valid JSON");
  }
  return validateState(parsed, statePath);
}

/**
 * Removes cursors last updated more than 60 minutes ago.
 * @param {State} state
 * @param {number} nowEpoch
 */
function pruneConversations(state, nowEpoch) {
  for (const [cid, cursor] of Object.entries(state.conversations)) {
    if (nowEpoch - cursor.updated_epoch > MAX_GAP_SECONDS) {
      delete state.conversations[cid];
    }
  }
}

/**
 * Atomically persists a JSON file via temp file + rename.
 * @param {string} filePath
 * @param {State | RecordStatus} value
 */
function writeJsonFileAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, filePath);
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
 * Prepares the state file at install time while holding the state lock. A valid file is left
 * untouched; a missing or invalid one is replaced by an empty state installed now.
 * Throws when the lock cannot be acquired or the file cannot be read.
 * @param {string} statePath
 * @returns {"kept" | "created" | "recreated"}
 */
export function prepareStateFile(statePath) {
  const lockPath = `${statePath}.lock`;
  const lockIdentity = acquireStateLock(lockPath);
  try {
    /** @type {"created" | "recreated"} */
    let result = "created";
    if (statSync(statePath, { throwIfNoEntry: false }) !== undefined) {
      try {
        readStateFile(statePath);
        return "kept";
      } catch (err) {
        if (!(err instanceof StateFileError)) {
          throw err;
        }
        result = "recreated";
      }
    }
    writeJsonFileAtomic(
      statePath,
      createEmptyState(Math.floor(Date.now() / 1000)),
    );
    return result;
  } finally {
    releaseStateLock(lockPath, lockIdentity);
  }
}

/**
 * @param {number | null} httpStatus
 * @returns {boolean}
 */
function isAcceptedStatus(httpStatus) {
  return httpStatus !== null && httpStatus >= 200 && httpStatus < 300;
}

/**
 * Accumulates the observation POSTs of one run into a single `last_send` value:
 * the result of the latest POST, the latest accepted epoch, and the total accepted count.
 */
function createSendRecorder() {
  /** @type {LastSend | null} */
  let lastSend = null;
  return {
    /**
     * @param {number} attemptedEpoch
     * @param {number | null} httpStatus null when no response was received
     * @param {number} observationCount
     * @returns {LastSend}
     */
    record(attemptedEpoch, httpStatus, observationCount) {
      const ok = isAcceptedStatus(httpStatus);
      lastSend = {
        attempted_epoch: attemptedEpoch,
        ok_epoch: ok ? attemptedEpoch : (lastSend?.ok_epoch ?? null),
        result: ok
          ? "ok"
          : httpStatus === null
            ? "network_error"
            : "http_error",
        http_status: httpStatus,
        sent_count: (lastSend?.sent_count ?? 0) + (ok ? observationCount : 0),
      };
      return lastSend;
    },
  };
}

/**
 * Merges a run's `last_send` into the stored one. The later attempt wins, and
 * `ok_epoch` keeps the latest success of either.
 * @param {LastSend | null} existing
 * @param {LastSend} candidate
 * @returns {LastSend}
 */
function mergeLastSend(existing, candidate) {
  if (existing === null) {
    return candidate;
  }
  const latest =
    candidate.attempted_epoch >= existing.attempted_epoch
      ? candidate
      : existing;
  const okEpoch = Math.max(existing.ok_epoch ?? -1, candidate.ok_epoch ?? -1);
  return { ...latest, ok_epoch: okEpoch === -1 ? null : okEpoch };
}

/** @typedef {{ version: 1, last_record: LastSend }} RecordStatus */

/** The record status file was read, but its contents are not a valid record status. */
class RecordStatusFileError extends Error {}

/**
 * @param {unknown} value
 * @param {number} keyCount
 * @returns {value is Record<string, unknown>}
 */
function isObjectWithKeyCount(value, keyCount) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keyCount
  );
}

/**
 * Validates version 1 record status strictly: no missing, extra, or contradictory fields.
 * @param {unknown} raw
 * @returns {LastSend | null} null if it is not valid
 */
function validateRecordStatus(raw) {
  if (
    !isObjectWithKeyCount(raw, 2) ||
    raw.version !== 1 ||
    !isObjectWithKeyCount(raw.last_record, 5)
  ) {
    return null;
  }
  const last = parseSendResult(raw.last_record);
  if (
    last === null ||
    (last.result === "ok") !== isAcceptedStatus(last.http_status) ||
    last.sent_count !== (last.result === "ok" ? 1 : 0)
  ) {
    return null;
  }
  return last;
}

/**
 * Reads the last `--record` result, or null if there is none.
 * @param {string} recordPath
 * @returns {LastSend | null}
 */
function readRecordStatusFile(recordPath) {
  let raw;
  try {
    raw = readFileSync(recordPath, "utf8");
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err ? err.code : undefined;
    if (code === "ENOENT") {
      return null;
    }
    throw new Error(
      `Cannot read record status file ${recordPath}: ${String(code ?? err)}`,
    );
  }
  let lastRecord;
  try {
    lastRecord = validateRecordStatus(JSON.parse(raw));
  } catch {
    lastRecord = null;
  }
  if (lastRecord === null) {
    throw new RecordStatusFileError(
      `Record status file ${recordPath} is not valid; delete it or re-run install.sh to remove it`,
    );
  }
  return lastRecord;
}

/**
 * Merges the result of one `--record` POST into the record status file (see `mergeLastSend`),
 * replacing an invalid file. Takes no lock: of two writes that overlap between reading and
 * renaming, one can be lost.
 * @param {string} recordPath
 * @param {number} attemptedEpoch
 * @param {number | null} httpStatus null when no response was received
 */
function saveRecordResult(recordPath, attemptedEpoch, httpStatus) {
  let existing = null;
  try {
    existing = readRecordStatusFile(recordPath);
  } catch (err) {
    if (!(err instanceof RecordStatusFileError)) {
      throw err;
    }
  }
  const result = createSendRecorder().record(attemptedEpoch, httpStatus, 1);
  writeJsonFileAtomic(recordPath, {
    version: 1,
    last_record: mergeLastSend(existing, result),
  });
}

/**
 * Removes an invalid record status file at install time and leaves a valid one untouched.
 * Throws when the file cannot be read.
 * @param {string} statePath
 * @returns {string | null} the path of the removed file
 */
export function removeInvalidRecordStatus(statePath) {
  const recordPath = recordStatusPathFor(statePath);
  try {
    readRecordStatusFile(recordPath);
    return null;
  } catch (err) {
    if (!(err instanceof RecordStatusFileError)) {
      throw err;
    }
    rmSync(recordPath, { force: true });
    return recordPath;
  }
}

/**
 * Holds the state lock from reading the cursors until the last POST result is saved.
 * @typedef {{
 *   installedEpoch: number,
 *   cursorOf: (conversationId: string) => Cursor | null,
 *   advance: (conversationId: string, cursor: Cursor) => void,
 *   refreshLock: () => void,
 *   recordPost: (attemptedEpoch: number, httpStatus: number | null, observationCount: number) => void,
 *   save: () => void,
 * }} SendSession
 */

/**
 * Runs `action` while holding the state lock. The state is read once; `advance` and
 * `recordPost` change it in memory and `save` writes it if it changed.
 * `refreshLock` (before each POST) and `save` throw once another process took the lock over.
 * @template T
 * @param {string} statePath
 * @param {(session: SendSession) => Promise<T>} action
 * @returns {Promise<T>}
 */
async function withSendSession(statePath, action) {
  const lockPath = `${statePath}.lock`;
  const lockIdentity = acquireStateLock(lockPath);
  const assertLockOwned = () => {
    const currentStat = lstatSync(lockPath, { throwIfNoEntry: false });
    if (
      currentStat === undefined ||
      currentStat.dev !== lockIdentity.dev ||
      currentStat.ino !== lockIdentity.ino
    ) {
      throw new Error(`Lost the state lock while sending: ${lockPath}`);
    }
  };
  try {
    const state = readStateFile(statePath);
    const previousSend = state.last_send;
    const recorder = createSendRecorder();
    let changed = false;
    return await action({
      installedEpoch: state.installed_epoch,
      cursorOf: (conversationId) => state.conversations[conversationId] ?? null,
      advance(conversationId, cursor) {
        state.conversations[conversationId] = cursor;
        changed = true;
      },
      refreshLock() {
        assertLockOwned();
        const now = new Date();
        utimesSync(lockPath, now, now);
      },
      recordPost(attemptedEpoch, httpStatus, observationCount) {
        state.last_send = mergeLastSend(
          previousSend,
          recorder.record(attemptedEpoch, httpStatus, observationCount),
        );
        changed = true;
      },
      save() {
        if (!changed) {
          return;
        }
        assertLockOwned();
        pruneConversations(state, Math.floor(Date.now() / 1000));
        writeJsonFileAtomic(statePath, state);
        changed = false;
      },
    });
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
 * Returns the conversations modified within the last 60 minutes ordered by mtimeMs ascending.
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
  return candidates;
}

/**
 * Parses CLI arguments strictly (fail-fast on unknown flags, mode conflicts, or missing values).
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {"default" | "hook" | "send" | "dry-run" | "read-only" | "record" | "status" | "help"} */
  let mode = "default";
  let modeExplicit = false;
  let transcriptPath = null;
  let conversationId = null;
  let url = null;
  let settingsHash = null;
  /** @type {number | null} */
  let nowEpoch = null;
  let hitFlag = false;
  let missFlag = false;
  /** @type {string | null} */
  let previousTotalInputTokensRaw = null;
  /** @type {string | null} */
  let totalInputTokensRaw = null;
  /** @type {string | null} */
  let cacheReadTokensRaw = null;
  let detachFlag = false;
  let testSendFlag = false;
  /** @type {Record<string, string>} */
  const weatherParams = {};

  /**
   * @param {"hook" | "send" | "dry-run" | "read-only" | "record" | "status" | "help"} nextMode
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
    } else if (arg === "--status") {
      setMode("status", arg);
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
    } else if (arg === "--hit") {
      hitFlag = true;
    } else if (arg === "--miss") {
      missFlag = true;
    } else if (arg === "--previous-total-input-tokens") {
      previousTotalInputTokensRaw = requireValue(arg, i);
      i += 1;
    } else if (arg === "--total-input-tokens") {
      totalInputTokensRaw = requireValue(arg, i);
      i += 1;
    } else if (arg === "--cache-read-tokens") {
      cacheReadTokensRaw = requireValue(arg, i);
      i += 1;
    } else if (arg === "--detach") {
      detachFlag = true;
    } else if (arg === "--test-send") {
      testSendFlag = true;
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
    hitFlag,
    missFlag,
    previousTotalInputTokensRaw,
    totalInputTokensRaw,
    cacheReadTokensRaw,
    detachFlag,
    testSendFlag,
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
      "resolution_minutes",
      String(validatedQuery.resolution_minutes),
    );
  }
  if (validatedQuery.window_minutes !== undefined) {
    weatherUrl.searchParams.set(
      "window_minutes",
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
  if (validatedQuery.gap_seconds !== undefined) {
    weatherUrl.searchParams.set(
      "gap_seconds",
      String(validatedQuery.gap_seconds),
    );
  }
  const response = await fetch(weatherUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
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
  let installedEpoch = 0;
  if (conversationId !== null) {
    const state = readStateFile(getStateFilePath());
    installedEpoch = state.installed_epoch;
    cursor = state.conversations[conversationId] ?? null;
  }
  const currentSettingsHash = computeLocalSettingsHash({
    override: cliSettingsHash,
  });
  const nowEpoch = cliNowEpoch ?? Math.floor(Date.now() / 1000);
  const scan = scanTranscript(transcriptPath, { cursor, nowEpoch });
  const { evaluations, observations } = evaluateTranscriptPairs(scan, {
    cursor,
    currentSettingsHash,
    nowEpoch,
    installedEpoch,
  });

  const output = {
    conversation_id: conversationId,
    bytes_read: scan.bytesRead,
    skipped_rows: scan.skippedRows,
    accepted_count: observations.length,
    filtered_count: evaluations.length - observations.length,
    evaluations,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

/**
 * Prints the observation batches the default mode would send at the same moment, without
 * network access, locks, or writes. The output has no conversation IDs, paths, step numbers,
 * or settings hashes.
 * @param {string | null} cliUrl
 * @param {number | null} cliNowEpoch
 */
function runPreview(cliUrl, cliNowEpoch) {
  const nowMs = cliNowEpoch !== null ? cliNowEpoch * 1000 : Date.now();
  const nowEpoch = Math.floor(nowMs / 1000);
  const state = readStateFile(getStateFilePath());
  const endpointUrl = findEndpointUrl(cliUrl);
  const evaluated = evaluateTargets(discoverFreshTranscripts(nowMs), {
    cursorOf: (conversationId) => state.conversations[conversationId] ?? null,
    installedEpoch: state.installed_epoch,
    currentSettingsHash: computeLocalSettingsHash(),
    nowEpoch,
    skipUnreadable: true,
  });

  /** @type {Array<{ observations: Observation[] }>} */
  const batches = [];
  let pendingObservations = 0;
  /** @type {Record<string, number>} */
  const excludedSteps = {};
  for (const { plan, evaluations } of evaluated) {
    for (let start = 0; start < plan.length; ) {
      const { observations, next } = takeBatch(plan, start, nowEpoch);
      start = next;
      if (observations.length > 0) {
        batches.push({ observations });
        pendingObservations += observations.length;
      }
    }
    for (const { reason } of evaluations) {
      if (reason !== null) {
        countExcluded(excludedSteps, reason);
      }
    }
  }

  const output = {
    endpoint_url: endpointUrl,
    evaluated_at: nowEpoch,
    pending_observations: pendingObservations,
    batches,
    excluded_steps: excludedSteps,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

/**
 * Checks whether hooks.json has a command under hooks.embercline Stop.
 * @returns {boolean}
 */
function readStopHookRegistered() {
  const hooksPath = getHooksFilePath();
  let raw;
  try {
    raw = readFileSync(hooksPath, "utf8");
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "ENOENT"
    ) {
      return false;
    }
    throw err;
  }
  if (raw.trim().length === 0) {
    return false;
  }
  let hooks;
  try {
    hooks = JSON.parse(raw);
  } catch {
    throw new Error(`Hooks file ${hooksPath} is not valid JSON`);
  }
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    throw new Error(`Hooks file ${hooksPath} must be a JSON object`);
  }
  const stop = hooks.embercline?.Stop;
  return (
    Array.isArray(stop) &&
    stop.some(
      (entry) => typeof entry?.command === "string" && entry.command.length > 0,
    )
  );
}

/**
 * @param {Record<string, number>} excludedSteps
 * @param {string} reason
 */
function countExcluded(excludedSteps, reason) {
  excludedSteps[reason] = (excludedSteps[reason] ?? 0) + 1;
}

/**
 * Counts sent, pending, and excluded steps in the transcripts the default mode would scan.
 * Processed steps are re-evaluated from the transcript, limited to the last 60 minutes; the
 * others get the same evaluation as the next send.
 * @param {State} state
 * @param {number} nowMs
 */
function summarizeRecentTranscripts(state, nowMs) {
  const nowEpoch = Math.floor(nowMs / 1000);
  const currentSettingsHash = computeLocalSettingsHash();
  let conversations = 0;
  let sentSteps = 0;
  let pendingObservations = 0;
  /** @type {number | null} */
  let oldestPendingEpoch = null;
  /** @type {Record<string, number>} */
  const excludedSteps = {};

  for (const target of discoverFreshTranscripts(nowMs)) {
    const cursor = state.conversations[target.conversationId] ?? null;
    let scan;
    try {
      scan = scanTranscript(target.transcriptPath, {
        cursor,
        nowEpoch,
        coverWindow: true,
      });
    } catch {
      // Same isolation as the default mode: skip only this conversation
      continue;
    }
    conversations += 1;

    if (cursor !== null) {
      const processed = evaluateTranscriptPairs(
        {
          ...scan,
          responses: scan.responses.filter((r) =>
            isProcessedResponse(r, cursor, scan.regenerated),
          ),
        },
        {
          cursor: null,
          currentSettingsHash,
          nowEpoch,
          installedEpoch: state.installed_epoch,
        },
      );
      for (const [i, step] of processed.plan.entries()) {
        // The first step of a truncated scan has no visible predecessor to evaluate against
        if (
          (i === 0 && scan.truncated) ||
          nowEpoch - step.cursor.last_epoch > MAX_GAP_SECONDS
        ) {
          continue;
        }
        const reason = processed.evaluations[i]?.reason ?? null;
        if (reason === null) {
          sentSteps += 1;
        } else {
          countExcluded(excludedSteps, reason);
        }
      }
    }

    const upcoming = evaluateTranscriptPairs(scan, {
      cursor,
      currentSettingsHash,
      nowEpoch,
      installedEpoch: state.installed_epoch,
    });
    for (const step of upcoming.plan) {
      if (step.observation !== null) {
        pendingObservations += 1;
        oldestPendingEpoch = Math.min(
          oldestPendingEpoch ?? step.cursor.last_epoch,
          step.cursor.last_epoch,
        );
      }
    }
    for (const { reason } of upcoming.evaluations) {
      if (reason !== null) {
        countExcluded(excludedSteps, reason);
      }
    }
  }

  return {
    window_minutes: MAX_GAP_SECONDS / 60,
    conversations,
    sent_steps: sentSteps,
    pending_observations: pendingObservations,
    oldest_pending_age_seconds:
      oldestPendingEpoch === null
        ? null
        : Math.max(0, nowEpoch - oldestPendingEpoch),
    excluded_steps: excludedSteps,
  };
}

/**
 * Prints local delivery status as JSON without network access, locks, or writes.
 */
function runStatus() {
  const statePath = getStateFilePath();
  const state = readStateFile(statePath);
  const output = {
    endpoint_url: findEndpointUrl(null),
    stop_hook_registered: readStopHookRegistered(),
    last_send: state.last_send,
    last_record: readRecordStatusFile(recordStatusPathFor(statePath)),
    recent: summarizeRecentTranscripts(state, Date.now()),
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

/**
 * @typedef {ReturnType<typeof evaluateTranscriptPairs>["plan"]} Plan
 * @typedef {NonNullable<Plan[number]["observation"]>} Observation
 */

/**
 * @param {Plan[number]} step
 * @param {number} nowEpoch
 * @returns {boolean} false for excluded steps and for observations that are stale by now
 */
function isSendable(step, nowEpoch) {
  return (
    step.observation !== null &&
    nowEpoch - step.cursor.last_epoch <= MAX_GAP_SECONDS
  );
}

/**
 * Takes the next batch of at most MAX_BATCH_OBSERVATIONS (64) from a plan, with each
 * `age_seconds` measured at `nowEpoch`. Steps that are not sent are passed over: those before
 * the first observation up to `leadingCursor`, later ones up to `cursor`.
 * @param {Plan} plan
 * @param {number} start
 * @param {number} nowEpoch
 */
function takeBatch(plan, start, nowEpoch) {
  /** @type {Observation[]} */
  const observations = [];
  /** @type {Cursor | null} */
  let leadingCursor = null;
  /** @type {Cursor | null} */
  let cursor = null;
  let next = start;
  for (; next < plan.length; next += 1) {
    const step = /** @type {Plan[number]} */ (plan[next]);
    if (step.observation !== null && isSendable(step, nowEpoch)) {
      if (observations.length === MAX_BATCH_OBSERVATIONS) {
        break;
      }
      observations.push({
        ...step.observation,
        age_seconds: observationAgeSeconds(step.cursor.last_epoch, nowEpoch),
      });
    } else if (observations.length === 0) {
      leadingCursor = step.cursor;
    }
    cursor = step.cursor;
  }
  return { observations, leadingCursor, cursor, next };
}

/**
 * Reads the `message` and `errors` of an HTTP 400 as indented lines, one per error up to
 * MAX_PRINTED_ERRORS, with control and format characters replaced. Returns no lines for any
 * other status or for a body of another shape.
 * @param {Response} response
 * @returns {Promise<string[]>}
 */
async function readRejectionLines(response) {
  if (response.status !== 400) {
    return [];
  }
  /** @type {any} */
  let body;
  try {
    body = await response.json();
  } catch {
    return [];
  }
  if (
    typeof body?.message !== "string" ||
    !Array.isArray(body.errors) ||
    !body.errors.every(
      (/** @type {any} */ e) =>
        Number.isInteger(e?.index) &&
        typeof e.field === "string" &&
        typeof e.reason === "string",
    )
  ) {
    return [];
  }
  /** @type {Array<{ index: number, field: string, reason: string }>} */
  const errors = body.errors;
  const lines = [
    body.message,
    ...errors
      .slice(0, MAX_PRINTED_ERRORS)
      .map((e) => `[${e.index}] ${e.field}: ${e.reason}`),
  ];
  if (errors.length > MAX_PRINTED_ERRORS) {
    lines.push(`... and ${errors.length - MAX_PRINTED_ERRORS} more`);
  }
  return lines.map(
    (line) => `  ${line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "\uFFFD")}`,
  );
}

/**
 * Describes a failed observation POST: the URL and status, then the details of an HTTP 400.
 * @param {string} postUrl
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function describeFailedPost(postUrl, response) {
  return [
    `POST ${postUrl} failed with HTTP ${response.status}`,
    ...(await readRejectionLines(response)),
  ].join("\n");
}

/**
 * Sends the plans in batches, one POST at a time, and saves the reached cursor and `last_send`
 * after every POST. A conversation stops at its first failed POST.
 * With `query`, the last POST carries it, and its response is returned.
 * Throws after all conversations if a POST got HTTP 400 or the one with `query` failed.
 * @param {SendSession} session
 * @param {string} endpointUrl
 * @param {Array<{ conversationId: string, plan: Plan }>} plans
 * @param {ReturnType<typeof validateWeatherQueryParams> | null} query
 * @returns {Promise<Response | null>}
 */
async function sendPlans(session, endpointUrl, plans, query) {
  const postUrl = `${endpointUrl}/api/v1/observations`;
  /** @type {Response | null} */
  let queried = null;
  /** @type {string[]} */
  const failures = [];
  for (const [index, { conversationId, plan }] of plans.entries()) {
    for (let start = 0; start < plan.length; ) {
      const nowEpoch = Math.floor(Date.now() / 1000);
      const batch = takeBatch(plan, start, nowEpoch);
      start = batch.next;
      if (batch.leadingCursor !== null) {
        session.advance(conversationId, batch.leadingCursor);
      }
      if (batch.observations.length === 0) {
        break;
      }
      const isLast =
        start === plan.length &&
        !plans
          .slice(index + 1)
          .some((later) => later.plan.some((s) => isSendable(s, nowEpoch)));
      const withQuery = query !== null && isLast;

      session.refreshLock();
      /** @type {Response | null} */
      let response = null;
      let networkError = "";
      try {
        response = await fetch(postUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            observations: batch.observations,
            ...(withQuery && { query }),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
      } catch (err) {
        networkError = err instanceof Error ? err.message : String(err);
      }
      session.recordPost(
        nowEpoch,
        response?.status ?? null,
        batch.observations.length,
      );
      if (response?.ok && batch.cursor !== null) {
        session.advance(conversationId, batch.cursor);
      }
      session.save();
      if (!response?.ok) {
        if (withQuery || response?.status === 400) {
          failures.push(
            response === null
              ? networkError
              : await describeFailedPost(postUrl, response),
          );
        }
        break;
      }
      if (withQuery) {
        queried = response;
      }
    }
  }
  session.save();
  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
  return queried;
}

/**
 * Reads `body.snapshot` (WeatherSnapshot) from an accepted POST response.
 * @param {Response} response
 * @param {string} endpointUrl
 * @returns {Promise<Record<string, unknown>>}
 */
async function readPostedSnapshot(response, endpointUrl) {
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
      `POST ${endpointUrl}/api/v1/observations response did not contain a valid "snapshot" object`,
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
 *   previous_total_input_tokens?: number,
 *   total_input_tokens?: number,
 *   cache_read_tokens?: number,
 * }}
 */
export function buildRecordObservation(args) {
  if (args.testSendFlag && args.detachFlag) {
    throw new Error("Cannot combine --test-send with --detach");
  }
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
  if (args.weatherParams.gap === undefined) {
    throw new Error("--record requires --gap <0..3600>");
  }
  const gap_seconds = parseStrictIntArg(
    args.weatherParams.gap,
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
    args.previousTotalInputTokensRaw !== null ||
    args.totalInputTokensRaw !== null ||
    args.cacheReadTokensRaw !== null;

  if (args.hitFlag && args.missFlag) {
    throw new Error("Cannot specify both --hit and --miss");
  }
  if (hasBool && hasTokens) {
    throw new Error(
      "Cannot combine --hit/--miss with --previous-total-input-tokens/--total-input-tokens/--cache-read-tokens",
    );
  }
  if (!hasBool && !hasTokens) {
    throw new Error(
      "--record requires --hit, --miss, or all of --previous-total-input-tokens, --total-input-tokens, and --cache-read-tokens",
    );
  }

  if (hasTokens) {
    if (
      args.previousTotalInputTokensRaw === null ||
      args.totalInputTokensRaw === null ||
      args.cacheReadTokensRaw === null
    ) {
      throw new Error(
        "--previous-total-input-tokens, --total-input-tokens, and --cache-read-tokens must all be provided",
      );
    }
    const previous_total_input_tokens = parseStrictIntArg(
      args.previousTotalInputTokensRaw,
      "--previous-total-input-tokens",
      1,
    );
    const total_input_tokens = parseStrictIntArg(
      args.totalInputTokensRaw,
      "--total-input-tokens",
      previous_total_input_tokens,
    );
    const cache_read_tokens = parseStrictIntArg(
      args.cacheReadTokensRaw,
      "--cache-read-tokens",
      0,
      total_input_tokens,
    );
    const tokens = {
      previous_total_input_tokens,
      total_input_tokens,
      cache_read_tokens,
    };
    return route !== undefined
      ? { model, route, gap_seconds, ...tokens }
      : { model, gap_seconds, ...tokens };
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
      "--previous-total-input-tokens",
      String(observation.previous_total_input_tokens),
      "--total-input-tokens",
      String(observation.total_input_tokens),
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
 * With `testSend`, the server interprets the observation without recording it.
 * `onResult` gets the HTTP status, or null when no response was received, before the body is read.
 * @param {string} endpointUrl
 * @param {ReturnType<typeof buildRecordObservation>} observation
 * @param {boolean} testSend
 * @param {(httpStatus: number | null) => void} onResult
 * @returns {Promise<Record<string, unknown>>}
 */
export async function postRecordObservation(
  endpointUrl,
  observation,
  testSend,
  onResult,
) {
  const postUrl = `${endpointUrl}/api/v1/observations`;
  let response;
  try {
    response = await fetch(postUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(
        testSend ? { observation, dry_run: true } : { observation },
      ),
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    onResult(null);
    throw err;
  }
  onResult(response.status);
  if (!response.ok) {
    throw new Error(await describeFailedPost(postUrl, response));
  }
  const data = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`POST ${postUrl} returned invalid JSON response`);
  }
  return /** @type {Record<string, unknown>} */ (data);
}

/**
 * Evaluates the unprocessed steps of each conversation in order.
 * @param {Array<{ conversationId: string, transcriptPath: string }>} targets
 * @param {{
 *   cursorOf: (conversationId: string) => Cursor | null,
 *   installedEpoch: number,
 *   currentSettingsHash: string,
 *   nowEpoch: number,
 *   skipUnreadable: boolean,
 * }} options `skipUnreadable` leaves out a conversation whose transcript cannot be read; otherwise
 * the read error is thrown.
 */
function evaluateTargets(targets, options) {
  const {
    cursorOf,
    installedEpoch,
    currentSettingsHash,
    nowEpoch,
    skipUnreadable,
  } = options;
  const evaluated = [];
  for (const { conversationId, transcriptPath } of targets) {
    const cursor = cursorOf(conversationId);
    let scan;
    try {
      scan = scanTranscript(transcriptPath, { cursor, nowEpoch });
    } catch (err) {
      if (skipUnreadable) {
        continue;
      }
      throw err;
    }
    const { plan, evaluations } = evaluateTranscriptPairs(scan, {
      cursor,
      currentSettingsHash,
      nowEpoch,
      installedEpoch,
    });
    evaluated.push({ conversationId, plan, evaluations });
  }
  return evaluated;
}

/**
 * Default mode (when no mode flag is passed):
 * - Does not read stdin.
 * - Evaluates explicit transcript (fail-fast) or auto-discovered fresh transcripts (per-conversation error isolation).
 * - Holds the state lock from reading the cursors until the last POST result is saved (see `sendPlans`).
 * - Sends the final batch with `{ observations, query }` to receive `WeatherSnapshot` in the same response,
 *   or fetches `GET /api/v1/weather` after releasing the lock when no observation snapshot was returned.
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

  if (targets.length > 0) {
    const currentSettingsHash = computeLocalSettingsHash();
    const queried = await withSendSession(getStateFilePath(), (session) => {
      const plans = evaluateTargets(targets, {
        cursorOf: session.cursorOf,
        installedEpoch: session.installedEpoch,
        currentSettingsHash,
        nowEpoch,
        skipUnreadable: transcriptPath === null,
      });
      return sendPlans(session, endpointUrl, plans, validatedQuery);
    });
    if (queried !== null) {
      return await readPostedSnapshot(queried, endpointUrl);
    }
  }
  return await fetchWeatherSnapshot(endpointUrl, validatedQuery);
}

/**
 * Sends one conversation's unprocessed pairs while holding the state lock (see `sendPlans`),
 * stopping at the first failed POST. Throws if that POST got HTTP 400.
 * @param {string} transcriptPath
 * @param {string} conversationId
 * @param {string} endpointUrl
 */
export async function runSend(transcriptPath, conversationId, endpointUrl) {
  const currentSettingsHash = computeLocalSettingsHash();
  await withSendSession(getStateFilePath(), (session) => {
    const nowEpoch = Math.floor(Date.now() / 1000);
    const cursor = session.cursorOf(conversationId);
    const scan = scanTranscript(transcriptPath, { cursor, nowEpoch });
    const { plan } = evaluateTranscriptPairs(scan, {
      cursor,
      currentSettingsHash,
      nowEpoch,
      installedEpoch: session.installedEpoch,
    });
    return sendPlans(session, endpointUrl, [{ conversationId, plan }], null);
  });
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
    args.hitFlag ||
    args.missFlag ||
    args.previousTotalInputTokensRaw !== null ||
    args.totalInputTokensRaw !== null ||
    args.cacheReadTokensRaw !== null ||
    args.detachFlag ||
    args.testSendFlag;
  if (hasRecordFlags && args.mode !== "record") {
    throw new Error(
      "--hit, --miss, --previous-total-input-tokens, --total-input-tokens, --cache-read-tokens, --detach, and --test-send are only supported with --record",
    );
  }

  if (
    args.weatherParams.gap !== undefined &&
    args.mode !== "record" &&
    args.mode !== "read-only" &&
    args.mode !== "default"
  ) {
    throw new Error(
      "--gap is only supported with --record, --read-only, or the default mode",
    );
  }

  if (args.mode === "record") {
    const observation = buildRecordObservation(args);
    const endpointUrl = resolveEndpointUrl(args.url);
    const recordPath = recordStatusPathFor(getStateFilePath());
    if (args.detachFlag) {
      runRecordDetach(observation, endpointUrl);
      return;
    }
    const attemptedEpoch = Math.floor(Date.now() / 1000);
    const data = await postRecordObservation(
      endpointUrl,
      observation,
      args.testSendFlag,
      (httpStatus) => {
        if (args.testSendFlag) {
          return;
        }
        try {
          saveRecordResult(recordPath, attemptedEpoch, httpStatus);
        } catch (err) {
          // The POST is already done, so its own result decides the exit code
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(
            `embercline-hook: warning: could not save the send result to ${recordPath}: ${msg}\n`,
          );
        }
      },
    );
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  if (args.mode === "status") {
    if (
      args.transcriptPath !== null ||
      args.conversationId !== null ||
      args.url !== null ||
      Object.keys(args.weatherParams).length > 0
    ) {
      throw new Error("--status does not accept other options");
    }
    runStatus();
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
    if (args.transcriptPath === null) {
      if (
        args.conversationId !== null ||
        args.settingsHash !== null ||
        Object.keys(args.weatherParams).length > 0
      ) {
        throw new Error(
          "--dry-run without a transcript path accepts only --url and --now-epoch",
        );
      }
      runPreview(args.url, args.nowEpoch);
      return;
    }
    if (args.transcriptPath.length === 0) {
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
