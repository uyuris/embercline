#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeConfigHash, extractObservationFromFile } from "./filter.mjs";

const HTTP_TIMEOUT_MS = 5000;
const WEATHER_QUERY_KEYS = ["resolution", "window", "model", "region", "route"];

/**
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeEndpointUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Embercline URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Embercline URL must use http or https protocol: ${rawUrl}`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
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
 * @returns {string}
 */
function getGeminiConfigDir() {
  const fromEnv = process.env.AGY_CONFIG_DIR;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  return path.join(os.homedir(), ".gemini", "config");
}

/**
 * Resolves Embercline endpoint URL strictly from CLI flag, EMBERCLINE_URL env,
 * or explicit config file. Fails fast if unset.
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
 * Reads previously recorded local config hash, or returns undefined if no state exists yet.
 * @param {string} statePath
 * @returns {string | undefined}
 */
function readPreviousConfigHash(statePath) {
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
      return undefined;
    }
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`State file ${statePath} must be a JSON object`);
  }
  if (
    typeof parsed.config_hash !== "string" ||
    parsed.config_hash.length === 0
  ) {
    return undefined;
  }
  return parsed.config_hash;
}

/**
 * Atomically persists the local config hash state.
 * @param {string} statePath
 * @param {string} configHash
 */
function writeConfigHash(statePath, configHash) {
  const dir = path.dirname(statePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  writeFileSync(
    tmpPath,
    `${JSON.stringify({ config_hash: configHash }, null, 2)}\n`,
    "utf8",
  );
  renameSync(tmpPath, statePath);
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
 * Extracts `transcriptPath` from a Stop hook stdin JSON payload.
 * @param {string} stdinText
 * @returns {string}
 */
function extractTranscriptPathFromStdin(stdinText) {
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
  return payload.transcriptPath;
}

/**
 * Parses CLI arguments strictly (fail-fast on unknown flags or missing values).
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let mode = "detach";
  let transcriptPath = null;
  let url = null;
  let prevConfigHash = null;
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
    } else if (arg === "--url") {
      url = requireValue(arg, i);
      i += 1;
    } else if (arg === "--prev-config-hash") {
      prevConfigHash = requireValue(arg, i);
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

  return { mode, transcriptPath, url, prevConfigHash, weatherParams };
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
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`GET ${weatherUrl} failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Evaluates transcript locally and prints the extraction/exclusion JSON to stdout.
 * @param {string} transcriptPath
 * @param {string | null} cliPrevConfigHash
 */
function runDryRun(transcriptPath, cliPrevConfigHash) {
  const currentConfigHash = computeConfigHash(getGeminiConfigDir());
  const previousConfigHash =
    cliPrevConfigHash !== null
      ? cliPrevConfigHash
      : readPreviousConfigHash(getStateFilePath());
  const result = extractObservationFromFile(transcriptPath, {
    currentConfigHash,
    previousConfigHash,
  });
  const output = {
    accepted: result.accepted,
    reason: result.reason,
    payload: result.accepted ? { observation: result.observation } : null,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

/**
 * Evaluates transcript and POSTs accepted anonymous observation to <endpoint>/api/v1/observations.
 * @param {string} transcriptPath
 * @param {string} endpointUrl
 */
async function runSend(transcriptPath, endpointUrl) {
  const statePath = getStateFilePath();
  const currentConfigHash = computeConfigHash(getGeminiConfigDir());
  const previousConfigHash = readPreviousConfigHash(statePath);
  const result = extractObservationFromFile(transcriptPath, {
    currentConfigHash,
    previousConfigHash,
  });
  writeConfigHash(statePath, currentConfigHash);

  if (!result.accepted) {
    return;
  }

  const response = await fetch(`${endpointUrl}/api/v1/observations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ observation: result.observation }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(
      `POST ${endpointUrl}/api/v1/observations failed with HTTP ${response.status}`,
    );
  }
}

/**
 * Spawns a detached `--send` child process and exits immediately so agy is never blocked.
 * @param {string} transcriptPath
 * @param {string} endpointUrl
 */
function runDetach(transcriptPath, endpointUrl) {
  const scriptPath = fileURLToPath(import.meta.url);
  const child = spawn(
    process.execPath,
    [
      scriptPath,
      "--send",
      "--transcript",
      transcriptPath,
      "--url",
      endpointUrl,
    ],
    {
      detached: true,
      stdio: "ignore",
      env: process.env,
    },
  );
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
    runDryRun(args.transcriptPath, args.prevConfigHash);
    return;
  }

  const endpointUrl = resolveEndpointUrl(args.url);
  const transcriptPath =
    args.transcriptPath ??
    extractTranscriptPathFromStdin(await readStdinText());

  if (args.mode === "send") {
    await runSend(transcriptPath, endpointUrl);
    return;
  }

  runDetach(transcriptPath, endpointUrl);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`embercline-hook: ${msg}\n`);
  process.exit(1);
});
