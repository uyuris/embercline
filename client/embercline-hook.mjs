#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeLocalSettingsHash,
  evaluateTranscriptPairs,
  isLowercaseUuid,
  normalizeEndpointUrl,
  resolveConversationId,
  scanTranscriptTail,
} from "./filter.mjs";

const OBSERVATION_HTTP_TIMEOUT_MS = 3000;
const READ_ONLY_HTTP_TIMEOUT_MS = 5000;
const MAX_CONVERSATIONS_TRACKED = 64;
const LOCK_ACQUIRE_DEADLINE_MS = 10000;
const LOCK_BACKOFF_INITIAL_MS = 50;
const LOCK_BACKOFF_MAX_MS = 400;
const WEATHER_QUERY_KEYS = ["resolution", "window", "model", "region", "route"];
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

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
 * Parses CLI arguments strictly (fail-fast on unknown flags or missing values).
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let mode = "detach";
  let transcriptPath = null;
  let conversationId = null;
  let url = null;
  let settingsHash = null;
  /** @type {Record<string, string>} */
  const weatherParams = {};

  function requireValue(flag, idx) {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--send") {
      if (mode !== "detach") {
        throw new Error(`Conflicting mode flag: ${arg}`);
      }
      mode = "send";
    } else if (arg === "--dry-run") {
      if (mode !== "detach") {
        throw new Error(`Conflicting mode flag: ${arg}`);
      }
      mode = "dry-run";
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        transcriptPath = next;
        i += 1;
      }
    } else if (arg === "--read-only") {
      if (mode !== "detach") {
        throw new Error(`Conflicting mode flag: ${arg}`);
      }
      mode = "read-only";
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
    weatherParams,
  };
}

/**
 * Fetches GET <endpoint>/api/v1/weather and writes JSON to stdout without sending any observation.
 * @param {string} endpointUrl
 * @param {Record<string, string>} weatherParams
 */
async function runReadOnly(endpointUrl, weatherParams) {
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
    signal: AbortSignal.timeout(READ_ONLY_HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`GET ${weatherUrl} failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Evaluates transcript locally without modifying state and prints all pair evaluations as JSON.
 * @param {string} transcriptPath
 * @param {string | null} cliConversationId
 * @param {string | null} cliSettingsHash
 */
function runDryRun(transcriptPath, cliConversationId, cliSettingsHash) {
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
  const nowEpoch = Math.floor(Date.now() / 1000);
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
 * Sends a single observation payload with 3s timeout, fail-open on network/HTTP errors.
 * @param {string} endpointUrl
 * @param {unknown} observation
 * @returns {Promise<boolean>}
 */
async function postObservationFailOpen(endpointUrl, observation) {
  try {
    const response = await fetch(`${endpointUrl}/api/v1/observations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ observation }),
      signal: AbortSignal.timeout(OBSERVATION_HTTP_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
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
    await postObservationFailOpen(endpointUrl, observation);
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

  if (args.mode === "read-only") {
    const endpointUrl = resolveEndpointUrl(args.url);
    await runReadOnly(endpointUrl, args.weatherParams);
    return;
  }

  if (args.mode === "dry-run") {
    if (!args.transcriptPath) {
      throw new Error("--dry-run requires a transcript path");
    }
    runDryRun(args.transcriptPath, args.conversationId, args.settingsHash);
    return;
  }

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
    throw new Error("Failed to resolve conversation UUID");
  }

  if (args.mode === "send") {
    await runSend(
      transcriptPath,
      conversationId,
      endpointUrl,
      args.settingsHash,
    );
    return;
  }

  runDetach(transcriptPath, conversationId, endpointUrl, args.settingsHash);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`embercline-hook: ${msg}\n`);
  process.exit(1);
});
