#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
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
  normalizeEndpointUrl,
  resolveConversationId,
  scanTranscriptTail,
} from "./filter.mjs";

const SEND_HTTP_TIMEOUT_MS = 3000;
const WEATHER_HTTP_TIMEOUT_MS = 5000;
const MAX_CONVERSATIONS_TRACKED = 64;
const LOCK_ACQUIRE_DEADLINE_MS = 10000;
const LOCK_BACKOFF_INITIAL_MS = 50;
const LOCK_BACKOFF_MAX_MS = 400;
const WEATHER_QUERY_KEYS = ["resolution", "window", "model", "region", "route"];
const UNSIGNED_INT_RE = /^\d+$/;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const HELP_TEXT = [
  "Usage:",
  "  node embercline-hook.mjs [options] [transcript_path]",
  "",
  "Modes:",
  "  (default)        Reads recent agy transcripts (within 60m, or --transcript),",
  "                   updates state.json, sends unsent observations via POST",
  "                   /api/v1/observations to receive WeatherSnapshot JSON in the",
  "                   same response, or falls back to GET /api/v1/weather when 0",
  "                   observations are pending. Does not read stdin.",
  "  --read-only      Fetches WeatherSnapshot JSON via GET /api/v1/weather only.",
  "                   Does not read transcripts or read/write state.json.",
  "  --dry-run <path> Evaluates a transcript locally and prints JSON to stdout.",
  "                   No network requests; does not modify state.json.",
  "  --hook           Stop hook entrypoint: reads hook JSON from stdin, spawns a",
  "                   detached --send child, prints {}, and exits 0.",
  "  --send           Updates state.json and sends unsent observations for",
  "                   --transcript via POST /api/v1/observations (fail-open).",
  "  -h, --help       Show this help and exit 0 without network or state access.",
  "",
  "Options:",
  "  --url <url>                Server base URL (overrides EMBERCLINE_URL / config.json)",
  "  --transcript <path>        Target transcript.jsonl path",
  "  --conversation-id <uuid>   Lowercase conversation UUID override",
  "  --resolution <1..10>       Elapsed-time bucket size in minutes (query)",
  "  --window <5..60>           Aggregation window in minutes (query)",
  "  --model <name>             Base model filter (query)",
  "  --region <APAC|NAM|EUR|OTHER>  Region filter (query)",
  "  --route <name>             Route filter (query)",
  "  --settings-hash <hash>     Settings hash override (--dry-run only)",
  "  --now-epoch <sec>          Reference Unix epoch seconds (--dry-run only)",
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
 * Probes an existing lock file and removes it if its holder PID is dead or malformed.
 * @param {string} lockPath
 */
function probeAndCleanStaleLock(lockPath) {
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
  const pidText = content.trim();
  if (/^[1-9][0-9]*$/.test(pidText) && processAlive(Number(pidText))) {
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
 * Acquires an exclusive hardlink PID lock at `lockPath` with stale PID recovery.
 * @param {string} lockPath
 */
function acquireStateLock(lockPath) {
  const dir = path.dirname(lockPath);
  mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + LOCK_ACQUIRE_DEADLINE_MS;
  let backoff = LOCK_BACKOFF_INITIAL_MS;

  for (;;) {
    const staged = path.join(
      dir,
      `.${path.basename(lockPath)}.${process.pid}.${Math.floor(Math.random() * 1e9)}.tmp`,
    );
    writeFileSync(staged, `${process.pid}\n`, "utf8");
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
      let won = false;
      try {
        won = sameFile(lstatSync(lockPath), lstatSync(staged));
      } catch {
        won = false;
      }
      rmSync(staged, { force: true });
      if (won) {
        return;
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
 * Releases the state lock file.
 * @param {string} lockPath
 */
function releaseStateLock(lockPath) {
  try {
    rmSync(lockPath, { force: true });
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
  mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(statePath)}.${process.pid}.${Math.floor(Math.random() * 1e9)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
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
 * Reads all of stdin as UTF-8 when stdin is not a TTY.
 * @returns {Promise<string>}
 */
async function readStdinText() {
  if (process.stdin.isTTY) {
    return "";
  }
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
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
 * Parses a strict non-negative integer CLI value within optional bounds.
 * @param {string} raw
 * @param {string} flag
 * @param {number} [min]
 * @param {number} [max]
 * @returns {number}
 */
function parseStrictIntArg(raw, flag, min, max) {
  if (!UNSIGNED_INT_RE.test(raw)) {
    throw new Error(`Invalid integer for ${flag}: ${raw}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Out-of-range integer for ${flag}: ${raw}`);
  }
  if (min !== undefined && value < min) {
    throw new Error(`${flag} must be >= ${min} (got ${value})`);
  }
  if (max !== undefined && value > max) {
    throw new Error(`${flag} must be <= ${max} (got ${value})`);
  }
  return value;
}

/**
 * Builds the `query` object for POST /api/v1/observations from CLI weather parameters.
 * Omitted parameters are not included.
 * @param {Record<string, string>} weatherParams
 * @returns {Record<string, string | number>}
 */
function buildPostWeatherQuery(weatherParams) {
  /** @type {Record<string, string | number>} */
  const query = {};
  if (weatherParams.resolution !== undefined) {
    query.resolution_minutes = parseStrictIntArg(
      weatherParams.resolution,
      "--resolution",
      1,
      10,
    );
  }
  if (weatherParams.window !== undefined) {
    query.window_minutes = parseStrictIntArg(
      weatherParams.window,
      "--window",
      5,
      60,
    );
  }
  if (weatherParams.model !== undefined) {
    query.model = weatherParams.model;
  }
  if (weatherParams.region !== undefined) {
    query.region = weatherParams.region;
  }
  if (weatherParams.route !== undefined) {
    query.route = weatherParams.route;
  }
  return query;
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
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err.code === "ENOENT" || err.code === "ENOTDIR")
      ) {
        continue;
      }
      throw err;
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
function parseArgs(argv) {
  /** @type {"default" | "hook" | "send" | "dry-run" | "read-only" | "help"} */
  let mode = "default";
  let modeExplicit = false;
  let transcriptPath = null;
  let conversationId = null;
  let url = null;
  let settingsHash = null;
  /** @type {number | null} */
  let nowEpoch = null;
  /** @type {Record<string, string>} */
  const weatherParams = {};

  /**
   * @param {"hook" | "send" | "dry-run" | "read-only" | "help"} nextMode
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
    weatherParams,
  };
}

/**
 * Fetches GET <endpoint>/api/v1/weather and writes WeatherSnapshot JSON to stdout.
 * @param {string} endpointUrl
 * @param {Record<string, string>} weatherParams
 */
async function fetchWeatherSnapshot(endpointUrl, weatherParams) {
  const weatherUrl = new URL(`${endpointUrl}/api/v1/weather`);
  for (const key of WEATHER_QUERY_KEYS) {
    const val = weatherParams[key];
    if (val !== undefined) {
      weatherUrl.searchParams.set(key, val);
    }
  }
  const response = await fetch(weatherUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(WEATHER_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`GET ${weatherUrl} failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`GET ${weatherUrl} returned invalid JSON snapshot`);
  }
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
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
 * Sends a single observation payload fail-open on network/HTTP errors.
 * @param {string} endpointUrl
 * @param {unknown} observation
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function postObservationFailOpen(endpointUrl, observation, timeoutMs) {
  try {
    const response = await fetch(`${endpointUrl}/api/v1/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ observation }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Sends the final observation together with weather query in one round-trip
 * and writes `body.snapshot` (WeatherSnapshot) to stdout. Fails fast on error.
 * @param {string} endpointUrl
 * @param {unknown} observation
 * @param {Record<string, string | number>} query
 */
async function postObservationAndPrintSnapshot(
  endpointUrl,
  observation,
  query,
) {
  const postUrl = `${endpointUrl}/api/v1/observations`;
  const response = await fetch(postUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ observation, query }),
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
  process.stdout.write(`${JSON.stringify(body.snapshot, null, 2)}\n`);
}

/**
 * Default mode (when no mode flag is passed):
 * - Never reads stdin.
 * - Evaluates explicit transcript or auto-discovered fresh transcripts under state lock.
 * - If K >= 1 unsent observations exist, sends 1..K-1 fail-open and the K-th with `{ observation, query }`
 *   to obtain `WeatherSnapshot` in a single round-trip.
 * - If 0 unsent observations exist, falls back to GET /api/v1/weather with identical JSON output.
 * @param {{
 *   endpointUrl: string,
 *   transcriptPath: string | null,
 *   conversationId: string | null,
 *   settingsHash: string | null,
 *   weatherParams: Record<string, string>,
 * }} opts
 */
async function runGiveAndTake(opts) {
  const {
    endpointUrl,
    transcriptPath,
    conversationId,
    settingsHash,
    weatherParams,
  } = opts;

  const query = buildPostWeatherQuery(weatherParams);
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

  /** @type {ReturnType<typeof evaluateTranscriptPairs>["observations"]} */
  const observations = [];

  if (targets.length > 0) {
    const currentSettingsHash = computeLocalSettingsHash({
      override: settingsHash,
    });
    const scannedTargets = targets.map((target) => ({
      conversationId: target.conversationId,
      scan: scanTranscriptTail(target.transcriptPath),
    }));

    const statePath = getStateFilePath();
    const lockPath = `${statePath}.lock`;
    acquireStateLock(lockPath);
    try {
      const { state, existed } = readStateFile(statePath);
      let mutated = !existed;

      for (const item of scannedTargets) {
        const cursor = state.conversations[item.conversationId] ?? null;
        const result = evaluateTranscriptPairs(item.scan, {
          cursor,
          currentSettingsHash,
          nowEpoch,
        });
        for (const obs of result.observations) {
          observations.push(obs);
        }
        if (result.nextCursor !== null) {
          state.conversations[item.conversationId] = result.nextCursor;
          mutated = true;
        }
      }

      if (mutated) {
        pruneConversations(state);
        writeStateFileAtomic(statePath, state);
      }
    } finally {
      releaseStateLock(lockPath);
    }
  }

  if (observations.length === 0) {
    await fetchWeatherSnapshot(endpointUrl, weatherParams);
    return;
  }

  for (let i = 0; i < observations.length - 1; i += 1) {
    await postObservationFailOpen(
      endpointUrl,
      observations[i],
      WEATHER_HTTP_TIMEOUT_MS,
    );
  }

  const lastObservation = observations[observations.length - 1];
  await postObservationAndPrintSnapshot(endpointUrl, lastObservation, query);
}

/**
 * Evaluates all unprocessed pairs for a conversation under state lock, persists cursor,
 * releases lock, and sequentially POSTs accepted observations fail-open with 3s timeout.
 * @param {string} transcriptPath
 * @param {string} conversationId
 * @param {string} endpointUrl
 * @param {string | null} cliSettingsHash
 */
async function runSend(
  transcriptPath,
  conversationId,
  endpointUrl,
  cliSettingsHash,
) {
  const statePath = getStateFilePath();
  const lockPath = `${statePath}.lock`;
  const scan = scanTranscriptTail(transcriptPath);
  const currentSettingsHash = computeLocalSettingsHash({
    override: cliSettingsHash,
  });
  const nowEpoch = Math.floor(Date.now() / 1000);

  /** @type {ReturnType<typeof evaluateTranscriptPairs>["observations"]} */
  let observations = [];

  acquireStateLock(lockPath);
  try {
    const { state, existed } = readStateFile(statePath);
    const cursor = state.conversations[conversationId] ?? null;
    const result = evaluateTranscriptPairs(scan, {
      cursor,
      currentSettingsHash,
      nowEpoch,
    });
    observations = result.observations;

    let mutated = !existed;
    if (result.nextCursor !== null) {
      state.conversations[conversationId] = result.nextCursor;
      pruneConversations(state);
      mutated = true;
    }
    if (mutated) {
      writeStateFileAtomic(statePath, state);
    }
  } finally {
    releaseStateLock(lockPath);
  }

  for (const observation of observations) {
    await postObservationFailOpen(
      endpointUrl,
      observation,
      SEND_HTTP_TIMEOUT_MS,
    );
  }
}

/**
 * Spawns a detached `--send` child process and exits immediately so agy is never blocked.
 * @param {string} transcriptPath
 * @param {string} conversationId
 * @param {string} endpointUrl
 * @param {string | null} cliSettingsHash
 */
function runDetach(
  transcriptPath,
  conversationId,
  endpointUrl,
  cliSettingsHash,
) {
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
  if (cliSettingsHash !== null) {
    childArgs.push("--settings-hash", cliSettingsHash);
  }
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  process.stdout.write("{}\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.mode === "help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (args.nowEpoch !== null && args.mode !== "dry-run") {
    throw new Error("--now-epoch is only supported with --dry-run");
  }

  if (args.mode === "read-only") {
    const endpointUrl = resolveEndpointUrl(args.url);
    await fetchWeatherSnapshot(endpointUrl, args.weatherParams);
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
    await runGiveAndTake({
      endpointUrl,
      transcriptPath: args.transcriptPath,
      conversationId: args.conversationId,
      settingsHash: args.settingsHash,
      weatherParams: args.weatherParams,
    });
    return;
  }

  if (args.mode === "send") {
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
    await runSend(
      args.transcriptPath,
      conversationId,
      endpointUrl,
      args.settingsHash,
    );
    return;
  }

  // args.mode === "hook"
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
    throw new Error("Failed to resolve conversation UUID");
  }

  runDetach(transcriptPath, conversationId, endpointUrl, args.settingsHash);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`embercline-hook: ${msg}\n`);
  process.exit(1);
});
