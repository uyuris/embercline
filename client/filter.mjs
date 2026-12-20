import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const USER_SETTINGS_CHANGE_TAG = "<USER_SETTINGS_CHANGE>";
const MAX_GAP_SECONDS = 3600;
const ROUTE_AGY_CLI = "agy-cli";

export const ALLOWED_BASE_MODELS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen-tiered",
  "gemini-helium",
];

const ALLOWED_BASE_MODEL_SET = new Set(ALLOWED_BASE_MODELS);
const EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh)$/;
const INSTANT_RE =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(Z|([+-])([0-9]{2}):?([0-9]{2}))$/;

/**
 * Normalizes a raw model identifier and checks membership in the 4-model allowlist.
 * @param {string} rawModel
 * @returns {"gemini-4-neon" | "gemini-4-carbon" | "gemini-4-hydrogen-tiered" | "gemini-helium" | null}
 */
export function normalizeAllowedBaseModel(rawModel) {
  if (typeof rawModel !== "string") {
    return null;
  }
  const normalized = rawModel
    .trim()
    .toLowerCase()
    .replace(EFFORT_SUFFIX_RE, "");
  return ALLOWED_BASE_MODEL_SET.has(normalized)
    ? /** @type {"gemini-4-neon" | "gemini-4-carbon" | "gemini-4-hydrogen-tiered" | "gemini-helium"} */ (
        normalized
      )
    : null;
}

/**
 * Parses an RFC 3339 timestamp string into integer Unix epoch seconds.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseInstantEpoch(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match = INSTANT_RE.exec(value);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    year < 1970 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  let offset = 0;
  if (match[7] !== "Z") {
    const offHours = Number(match[9]);
    const offMins = Number(match[10]);
    if (offHours > 23 || offMins > 59) {
      return null;
    }
    offset = (offHours * 3600 + offMins * 60) * (match[8] === "-" ? -1 : 1);
  }
  return Math.floor(ms / 1000) - offset;
}

/**
 * Recursively collects regular file paths under `dir`, sorted by POSIX relative path.
 * @param {string} rootDir
 * @param {string} currentDir
 * @param {string[]} acc
 */
function collectSortedFiles(rootDir, currentDir, acc) {
  let entries;
  try {
    entries = readdirSync(currentDir, { withFileTypes: true });
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "ENOENT"
    ) {
      return;
    }
    throw err;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectSortedFiles(rootDir, fullPath, acc);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, fullPath).split(path.sep).join("/");
      acc.push(rel);
    }
  }
}

/**
 * Computes a deterministic local-only SHA-256 digest of files under `configDir`.
 * The digest itself must never be transmitted externally.
 * @param {string} configDir
 * @returns {string}
 */
export function computeConfigHash(configDir) {
  const hash = createHash("sha256");
  const relFiles = [];
  collectSortedFiles(configDir, configDir, relFiles);
  for (const rel of relFiles) {
    hash.update(rel, "utf8");
    hash.update("\0", "utf8");
    hash.update(readFileSync(path.join(configDir, rel)));
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

/**
 * Classifies cache read ratio into the Embercline read_ratio_band.
 * @param {number} cacheReadTokens
 * @param {number} totalInputTokens
 * @returns {"0" | "1_25" | "25_50" | "50_75" | "75_100"}
 */
export function classifyReadRatioBand(cacheReadTokens, totalInputTokens) {
  if (cacheReadTokens <= 0 || totalInputTokens <= 0) {
    return "0";
  }
  const ratio = cacheReadTokens / totalInputTokens;
  if (ratio <= 0) {
    return "0";
  }
  if (ratio < 0.25) {
    return "1_25";
  }
  if (ratio < 0.5) {
    return "25_50";
  }
  if (ratio < 0.75) {
    return "50_75";
  }
  return "75_100";
}

/**
 * Parses a transcript.jsonl string into an array of JSON objects.
 * Fails fast on malformed JSON lines.
 * @param {string} content
 * @returns {Record<string, unknown>[]}
 */
export function parseTranscriptJsonl(content) {
  const lines = content.split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON on transcript line ${i + 1}: ${msg}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Transcript line ${i + 1} must be a JSON object`);
    }
    entries.push(parsed);
  }
  return entries;
}

/**
 * Checks whether an entry contains a `<USER_SETTINGS_CHANGE>` tag in any string field.
 * @param {unknown} value
 * @returns {boolean}
 */
function containsUserSettingsChange(value) {
  if (typeof value === "string") {
    return value.includes(USER_SETTINGS_CHANGE_TAG);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsUserSettingsChange(item)) {
        return true;
      }
    }
    return false;
  }
  if (value && typeof value === "object") {
    for (const fieldValue of Object.values(value)) {
      if (containsUserSettingsChange(fieldValue)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates and extracts token counts from a PLANNER_RESPONSE entry.
 * In agy transcript.jsonl, `input_tokens` is uncached input tokens and
 * `cache_read_tokens` is cached read tokens, so total input is their sum.
 * @param {Record<string, unknown>} entry
 * @returns {{ totalInputTokens: number, cacheReadTokens: number } | null}
 */
function extractTokenCounts(entry) {
  const inputTokens = entry.input_tokens;
  const cacheReadTokens = entry.cache_read_tokens;
  if (
    typeof inputTokens !== "number" ||
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    typeof cacheReadTokens !== "number" ||
    !Number.isFinite(cacheReadTokens) ||
    cacheReadTokens < 0
  ) {
    return null;
  }
  const totalInputTokens = inputTokens + cacheReadTokens;
  if (totalInputTokens <= 0) {
    return null;
  }
  return { totalInputTokens, cacheReadTokens };
}

/**
 * Extracts a minimal anonymous cache observation from parsed transcript entries.
 * Applies all 5 self-inflicted cache-miss exclusion rules.
 * Never returns prompt text, file paths, conversation IDs, user IDs, or config hashes.
 *
 * @param {Record<string, unknown>[]} entries
 * @param {{ currentConfigHash?: string, previousConfigHash?: string }} [options]
 * @returns {{
 *   accepted: boolean,
 *   reason: string | null,
 *   observation: {
 *     model: "gemini-4-neon" | "gemini-4-carbon" | "gemini-4-hydrogen-tiered" | "gemini-helium",
 *     route: "agy-cli",
 *     gap_seconds: number,
 *     cache_hit: boolean,
 *     read_ratio_band: "0" | "1_25" | "25_50" | "50_75" | "75_100"
 *   } | null
 * }}
 */
export function extractObservation(entries, options = {}) {
  const plannerIndices = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i]?.type === "PLANNER_RESPONSE") {
      plannerIndices.push(i);
    }
  }

  // Rule 1: Exclude first turn (no preceding PLANNER_RESPONSE)
  if (plannerIndices.length < 2) {
    return { accepted: false, reason: "first_turn", observation: null };
  }

  const prevIndex = plannerIndices[plannerIndices.length - 2];
  const currIndex = plannerIndices[plannerIndices.length - 1];
  const prev = entries[prevIndex];
  const curr = entries[currIndex];

  // Rule 2: Raw model string (including effort suffix) must match strictly
  if (
    typeof prev?.model !== "string" ||
    prev.model.length === 0 ||
    typeof curr?.model !== "string" ||
    curr.model.length === 0
  ) {
    return { accepted: false, reason: "missing_model", observation: null };
  }
  if (prev.model !== curr.model) {
    return { accepted: false, reason: "model_mismatch", observation: null };
  }
  const baseModel = normalizeAllowedBaseModel(curr.model);
  if (baseModel === null) {
    return { accepted: false, reason: "unsupported_model", observation: null };
  }

  // Rule 3: Exclude if <USER_SETTINGS_CHANGE> occurred between the two turns
  for (let i = prevIndex + 1; i < currIndex; i += 1) {
    if (containsUserSettingsChange(entries[i])) {
      return {
        accepted: false,
        reason: "user_settings_change",
        observation: null,
      };
    }
  }

  // Rule 4: Exclude if total input tokens decreased (compaction / truncation)
  const prevTokens = extractTokenCounts(prev);
  const currTokens = extractTokenCounts(curr);
  if (!prevTokens || !currTokens) {
    return { accepted: false, reason: "invalid_tokens", observation: null };
  }
  if (currTokens.totalInputTokens < prevTokens.totalInputTokens) {
    return {
      accepted: false,
      reason: "input_tokens_decreased",
      observation: null,
    };
  }

  // Rule 5: Exclude if local customization config hash changed since previous observation
  const { currentConfigHash, previousConfigHash } = options;
  if (
    typeof previousConfigHash === "string" &&
    previousConfigHash.length > 0 &&
    typeof currentConfigHash === "string" &&
    currentConfigHash !== previousConfigHash
  ) {
    return {
      accepted: false,
      reason: "config_hash_changed",
      observation: null,
    };
  }

  // Gap seconds check (integer Unix epoch diff within 0..3600)
  const prevEpoch = parseInstantEpoch(prev.created_at);
  const currEpoch = parseInstantEpoch(curr.created_at);
  if (prevEpoch === null || currEpoch === null) {
    return { accepted: false, reason: "invalid_timestamp", observation: null };
  }
  const gapSeconds = currEpoch - prevEpoch;
  if (
    !Number.isInteger(gapSeconds) ||
    gapSeconds < 0 ||
    gapSeconds > MAX_GAP_SECONDS
  ) {
    return { accepted: false, reason: "gap_out_of_range", observation: null };
  }

  return {
    accepted: true,
    reason: null,
    observation: {
      model: baseModel,
      route: ROUTE_AGY_CLI,
      gap_seconds: gapSeconds,
      cache_hit: 2 * currTokens.cacheReadTokens > currTokens.totalInputTokens,
      read_ratio_band: classifyReadRatioBand(
        currTokens.cacheReadTokens,
        currTokens.totalInputTokens,
      ),
    },
  };
}

/**
 * Reads a transcript.jsonl file and extracts a minimal anonymous observation.
 * @param {string} transcriptPath
 * @param {{ currentConfigHash?: string, previousConfigHash?: string }} [options]
 */
export function extractObservationFromFile(transcriptPath, options = {}) {
  const content = readFileSync(transcriptPath, "utf8");
  const entries = parseTranscriptJsonl(content);
  return extractObservation(entries, options);
}
