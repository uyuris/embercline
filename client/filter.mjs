import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const TAIL_READ_BYTES = 256 * 1024;
export const MAX_GAP_SECONDS = 3600;
export const MAX_FUTURE_SKEW_SECONDS = 300;
export const ROUTE_AGY_CLI = "agy-cli";

export const SETTINGS_RELATIVE_PATHS = [
  ".gemini/antigravity-cli/settings.json",
  ".gemini/config/config.json",
  ".gemini/config/hooks.json",
  ".gemini/config/mcp_config.json",
];

export const EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh)$/;
export const BASE_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
export const ROUTE_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const COARSE_REGIONS = ["APAC", "NAM", "EUR", "OTHER"];

const USER_SETTINGS_CHANGE_TAG = "<USER_SETTINGS_CHANGE>";
const COARSE_REGION_SET = new Set(COARSE_REGIONS);
const UNSIGNED_INT_RE = /^\d+$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BRAIN_UUID_RE =
  /(?:^|\/)brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/;
const INSTANT_RE =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(Z|([+-])([0-9]{2}):?([0-9]{2}))$/;

/**
 * Checks whether a string is a valid lowercase UUID.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isLowercaseUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * Checks whether a hostname is an RFC 2606 reserved example or invalid host.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isReservedExampleHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return (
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
  );
}

/**
 * Checks whether a hostname is a loopback address (127.0.0.1, localhost, [::1], ::1).
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "[::1]" ||
    host === "::1"
  );
}

/**
 * Validates and normalizes an Embercline endpoint URL.
 * Requires https:// except for loopback hosts (127.0.0.1, localhost, [::1]),
 * and rejects RFC 2606 reserved example/invalid hosts.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeEndpointUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Embercline URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Embercline URL must use https:// (or http:// for loopback): ${rawUrl}`,
    );
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Embercline URL must use https:// for non-loopback hosts (got ${parsed.hostname}): ${rawUrl}`,
    );
  }
  if (isReservedExampleHost(parsed.hostname)) {
    throw new Error(
      `Embercline URL uses a reserved RFC 2606 example/invalid host (${parsed.hostname}); replace it with your actual Embercline endpoint URL`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Normalizes a raw model identifier by trimming, lowercasing, stripping a single trailing
 * effort suffix, and validating against BASE_MODEL_RE.
 * @param {unknown} rawModel
 * @returns {string | null}
 */
export function normalizeBaseModel(rawModel) {
  if (typeof rawModel !== "string") {
    return null;
  }
  const normalized = rawModel
    .trim()
    .toLowerCase()
    .replace(EFFORT_SUFFIX_RE, "");
  return BASE_MODEL_RE.test(normalized) ? normalized : null;
}

/**
 * Parses a strict non-negative integer CLI value within optional bounds.
 * @param {string} raw
 * @param {string} flag
 * @param {number} [min]
 * @param {number} [max]
 * @returns {number}
 */
export function parseStrictIntArg(raw, flag, min, max) {
  if (typeof raw !== "string" || !UNSIGNED_INT_RE.test(raw)) {
    throw new Error(`Invalid integer for ${flag}: ${String(raw)}`);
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
 * Validates and normalizes CLI weather query arguments (`resolution`, `window`, `model`, `region`, `route`).
 * @param {Record<string, string | undefined>} params
 * @returns {{
 *   resolution_minutes?: number,
 *   window_minutes?: number,
 *   model?: string,
 *   region?: "APAC" | "NAM" | "EUR" | "OTHER",
 *   route?: string,
 * }}
 */
export function validateWeatherQueryParams(params) {
  /** @type {{
   *   resolution_minutes?: number,
   *   window_minutes?: number,
   *   model?: string,
   *   region?: "APAC" | "NAM" | "EUR" | "OTHER",
   *   route?: string,
   * }} */
  const query = {};
  if (params.resolution !== undefined) {
    query.resolution_minutes = parseStrictIntArg(
      params.resolution,
      "--resolution",
      1,
      10,
    );
  }
  if (params.window !== undefined) {
    query.window_minutes = parseStrictIntArg(params.window, "--window", 5, 60);
  }
  if (params.model !== undefined) {
    const normalizedModel = normalizeBaseModel(params.model);
    if (normalizedModel === null) {
      throw new Error(
        `Invalid --model (must match /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/): ${params.model}`,
      );
    }
    query.model = normalizedModel;
  }
  if (params.region !== undefined) {
    if (!COARSE_REGION_SET.has(params.region)) {
      throw new Error(
        `Invalid --region (must be one of: ${COARSE_REGIONS.join(", ")}): ${params.region}`,
      );
    }
    query.region = /** @type {"APAC" | "NAM" | "EUR" | "OTHER"} */ (
      params.region
    );
  }
  if (params.route !== undefined) {
    if (!ROUTE_RE.test(params.route)) {
      throw new Error(
        `Invalid --route (must match /^[a-z0-9][a-z0-9._-]{1,31}$/): ${params.route}`,
      );
    }
    query.route = params.route;
  }
  return query;
}

/**
 * Classifies cache read ratio into the Embercline read_ratio_band using exact integer arithmetic.
 * 50% boundary (2 * cacheReadTokens <= totalTokens) maps to "25_50" (cache_hit: false).
 * @param {number} cacheReadTokens
 * @param {number} totalTokens
 * @returns {"0" | "1_25" | "25_50" | "50_75" | "75_100"}
 */
export function classifyReadRatioBand(cacheReadTokens, totalTokens) {
  if (cacheReadTokens <= 0 || totalTokens <= 0) {
    return "0";
  }
  if (4 * cacheReadTokens < totalTokens) {
    return "1_25";
  }
  if (2 * cacheReadTokens <= totalTokens) {
    return "25_50";
  }
  if (4 * cacheReadTokens < 3 * totalTokens) {
    return "50_75";
  }
  return "75_100";
}

/**
 * Computes a deterministic local-only SHA-256 digest of the 4 agy settings files.
 * Framing: :present:<len>\n<bytes>\n / :absent\n / :unreadable\n.
 * The digest itself must never be transmitted externally.
 * @param {{ override?: string | null, homeDir?: string | null }} [options]
 * @returns {string}
 */
export function computeLocalSettingsHash(options = {}) {
  const { override, homeDir } = options;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  const home =
    typeof homeDir === "string" && homeDir.length > 0
      ? homeDir
      : process.env.AGY_HOME_DIR && process.env.AGY_HOME_DIR.length > 0
        ? process.env.AGY_HOME_DIR
        : os.homedir();
  const hash = createHash("sha256");
  if (!home) {
    hash.update("home:unset\n");
    return hash.digest("hex");
  }
  for (const rel of SETTINGS_RELATIVE_PATHS) {
    const abs = path.join(home, rel);
    try {
      const content = readFileSync(abs);
      hash.update(`${rel}:present:${content.length}\n`);
      hash.update(content);
      hash.update("\n");
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        err.code === "ENOENT"
      ) {
        hash.update(`${rel}:absent\n`);
      } else {
        hash.update(`${rel}:unreadable\n`);
      }
    }
  }
  return hash.digest("hex");
}

/**
 * Resolves a lowercase conversation UUID in priority order:
 * 1. explicitId (--conversation-id)
 * 2. hookConversationId (Stop hook stdin JSON conversationId)
 * 3. transcriptPath (/brain/<uuid>/ or UUID path segment)
 * 4. ANTIGRAVITY_CONVERSATION_ID env var
 *
 * @param {{
 *   transcriptPath: string,
 *   explicitId?: string | null,
 *   hookConversationId?: string | null,
 *   envConversationId?: string | null,
 *   required?: boolean,
 * }} options
 * @returns {string | null}
 */
export function resolveConversationId(options) {
  const {
    transcriptPath,
    explicitId,
    hookConversationId,
    envConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID ?? null,
    required = true,
  } = options;

  if (explicitId !== undefined && explicitId !== null && explicitId !== "") {
    if (!isLowercaseUuid(explicitId)) {
      throw new Error(
        `Invalid --conversation-id (must be lowercase UUID): ${explicitId}`,
      );
    }
    return explicitId;
  }

  if (
    hookConversationId !== undefined &&
    hookConversationId !== null &&
    hookConversationId !== ""
  ) {
    if (!isLowercaseUuid(hookConversationId)) {
      throw new Error(
        `Invalid conversationId in Stop hook stdin (must be lowercase UUID): ${hookConversationId}`,
      );
    }
    return hookConversationId;
  }

  const normalizedPath = transcriptPath.replace(/\\/g, "/");
  const brainMatch = BRAIN_UUID_RE.exec(normalizedPath);
  if (brainMatch?.[1]) {
    return brainMatch[1];
  }
  const segments = normalizedPath.split("/");
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg && isLowercaseUuid(seg)) {
      return seg;
    }
  }

  if (
    envConversationId !== undefined &&
    envConversationId !== null &&
    envConversationId !== ""
  ) {
    if (isLowercaseUuid(envConversationId)) {
      return envConversationId;
    }
    if (required) {
      throw new Error(
        `Invalid ANTIGRAVITY_CONVERSATION_ID (must be lowercase UUID): ${envConversationId}`,
      );
    }
  }

  if (required) {
    throw new Error(
      `Cannot resolve lowercase conversation UUID from --conversation-id, Stop hook stdin, transcript path (${transcriptPath}), or ANTIGRAVITY_CONVERSATION_ID`,
    );
  }
  return null;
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
 * Reads at most the trailing 256 KiB of `transcript.jsonl` in a single readSync call (O(1)).
 * Drops truncated leading line (when offset > 0) and unterminated trailing line (after last LF).
 * Fails fast on malformed JSON, non-object rows, or invalid PLANNER_RESPONSE created_at.
 *
 * @param {string} transcriptPath
 * @returns {{
 *   responses: Array<{
 *     step_index: number,
 *     epoch: number,
 *     model: string,
 *     input_tokens: number,
 *     cache_read_tokens: number,
 *     total_tokens: number,
 *   }>,
 *   settingsChangeSteps: number[],
 *   bytesRead: number,
 * }}
 */
export function scanTranscriptTail(transcriptPath) {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(transcriptPath, openFlags);
  let buf;
  let readStart = 0;
  let bytesRead = 0;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(
        `Transcript path is not a regular file: ${transcriptPath}`,
      );
    }
    const size = stat.size;
    if (size === 0) {
      return { responses: [], settingsChangeSteps: [], bytesRead: 0 };
    }
    readStart = Math.max(0, size - TAIL_READ_BYTES);
    const readLen = size - readStart;
    buf = Buffer.allocUnsafe(readLen);
    bytesRead = readSync(fd, buf, 0, readLen, readStart);
    if (bytesRead <= 0) {
      return { responses: [], settingsChangeSteps: [], bytesRead: 0 };
    }
    if (bytesRead < readLen) {
      buf = buf.subarray(0, bytesRead);
    }
  } finally {
    closeSync(fd);
  }

  let sliceStart = 0;
  if (readStart > 0) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl === -1) {
      return { responses: [], settingsChangeSteps: [], bytesRead };
    }
    sliceStart = firstNl + 1;
  }

  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < sliceStart) {
    return { responses: [], settingsChangeSteps: [], bytesRead };
  }

  const text = buf.subarray(sliceStart, lastNl).toString("utf8");
  const responses = [];
  const settingsChangeSteps = [];

  for (const line of text.split("\n")) {
    const rawLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (rawLine.length === 0) {
      continue;
    }
    const maybePlanner = rawLine.includes('"PLANNER_RESPONSE"');
    const maybeUser = rawLine.includes('"USER_INPUT"');
    if (!maybePlanner && !maybeUser) {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawLine);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON row in ${transcriptPath}: ${msg}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `Transcript row is not a JSON object in ${transcriptPath}`,
      );
    }

    if (parsed.type === "USER_INPUT") {
      if (
        typeof parsed.step_index === "number" &&
        Number.isInteger(parsed.step_index) &&
        containsUserSettingsChange(parsed)
      ) {
        settingsChangeSteps.push(parsed.step_index);
      }
      continue;
    }

    if (parsed.type === "PLANNER_RESPONSE") {
      if (
        typeof parsed.step_index !== "number" ||
        !Number.isInteger(parsed.step_index) ||
        typeof parsed.model !== "string" ||
        parsed.model.length === 0 ||
        typeof parsed.input_tokens !== "number" ||
        !Number.isFinite(parsed.input_tokens) ||
        parsed.input_tokens < 0 ||
        typeof parsed.cache_read_tokens !== "number" ||
        !Number.isFinite(parsed.cache_read_tokens) ||
        parsed.cache_read_tokens < 0
      ) {
        continue;
      }
      const epoch = parseInstantEpoch(parsed.created_at);
      if (epoch === null) {
        throw new Error(
          `Invalid created_at (${String(parsed.created_at)}) on PLANNER_RESPONSE step_index=${parsed.step_index} in ${transcriptPath}`,
        );
      }
      responses.push({
        step_index: parsed.step_index,
        epoch,
        model: parsed.model,
        input_tokens: parsed.input_tokens,
        cache_read_tokens: parsed.cache_read_tokens,
        total_tokens: parsed.input_tokens + parsed.cache_read_tokens,
      });
    }
  }

  return { responses, settingsChangeSteps, bytesRead };
}

/**
 * @param {number[]} settingsSteps
 * @param {number} prevStep
 * @param {number} currStep
 * @returns {boolean}
 */
function hasSettingsChangeBetween(settingsSteps, prevStep, currStep) {
  for (const s of settingsSteps) {
    if (s > prevStep && s < currStep) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates all unprocessed PLANNER_RESPONSE pairs after `cursor.last_step_index`.
 * Applies all 5 self-inflicted cache-miss exclusions, gap bounds (0..3600), and model format validation.
 * Never includes prompt text, file paths, conversation IDs, user IDs, or settings hashes in observations.
 *
 * @param {ReturnType<typeof scanTranscriptTail>} scan
 * @param {{
 *   cursor: {
 *     last_step_index: number,
 *     last_epoch: number,
 *     last_model: string,
 *     last_total_tokens: number,
 *     last_settings_hash: string,
 *     updated_epoch: number,
 *   } | null,
 *   currentSettingsHash: string,
 *   nowEpoch: number,
 * }} options
 * @returns {{
 *   evaluations: Array<{
 *     step_index: number,
 *     accepted: boolean,
 *     reason: string | null,
 *     payload: {
 *       observation: {
 *         model: string,
 *         route: "agy-cli",
 *         gap_seconds: number,
 *         cache_hit: boolean,
 *         read_ratio_band: "0" | "1_25" | "25_50" | "50_75" | "75_100",
 *       },
 *     } | null,
 *   }>,
 *   observations: Array<{
 *     model: string,
 *     route: "agy-cli",
 *     gap_seconds: number,
 *     cache_hit: boolean,
 *     read_ratio_band: "0" | "1_25" | "25_50" | "50_75" | "75_100",
 *   }>,
 *   plan: Array<{
 *     step_index: number,
 *     cursor: {
 *       last_step_index: number,
 *       last_epoch: number,
 *       last_model: string,
 *       last_total_tokens: number,
 *       last_settings_hash: string,
 *       updated_epoch: number,
 *     },
 *     observation: {
 *       model: string,
 *       route: "agy-cli",
 *       gap_seconds: number,
 *       cache_hit: boolean,
 *       read_ratio_band: "0" | "1_25" | "25_50" | "50_75" | "75_100",
 *     } | null,
 *   }>,
 *   nextCursor: {
 *     last_step_index: number,
 *     last_epoch: number,
 *     last_model: string,
 *     last_total_tokens: number,
 *     last_settings_hash: string,
 *     updated_epoch: number,
 *   } | null,
 * }}
 */
export function evaluateTranscriptPairs(scan, options) {
  const { cursor, currentSettingsHash, nowEpoch } = options;
  if (typeof nowEpoch !== "number" || !Number.isInteger(nowEpoch)) {
    throw new Error(
      `nowEpoch must be a finite integer Unix epoch in seconds (got ${String(nowEpoch)})`,
    );
  }

  let prev =
    cursor !== null
      ? {
          step_index: cursor.last_step_index,
          epoch: cursor.last_epoch,
          model: cursor.last_model,
          total_tokens: cursor.last_total_tokens,
          settings_hash: cursor.last_settings_hash,
        }
      : null;

  const evaluations = [];
  const observations = [];
  const plan = [];

  for (const curr of scan.responses) {
    if (cursor !== null && curr.step_index <= cursor.last_step_index) {
      continue;
    }

    let accepted = false;
    let reason = null;
    let observation = null;

    if (prev === null) {
      reason = "first_turn";
    } else if (nowEpoch - curr.epoch > MAX_GAP_SECONDS) {
      reason = "stale_observation";
    } else if (curr.epoch - nowEpoch > MAX_FUTURE_SKEW_SECONDS) {
      reason = "future_observation";
    } else if (prev.model !== curr.model) {
      reason = "model_mismatch";
    } else if (
      hasSettingsChangeBetween(
        scan.settingsChangeSteps,
        prev.step_index,
        curr.step_index,
      )
    ) {
      reason = "user_settings_change";
    } else if (
      curr.total_tokens < prev.total_tokens ||
      curr.total_tokens <= 0
    ) {
      reason = "input_tokens_decreased";
    } else if (prev.settings_hash !== currentSettingsHash) {
      reason = "settings_hash_changed";
    } else {
      const gap = curr.epoch - prev.epoch;
      if (!Number.isInteger(gap) || gap < 0 || gap > MAX_GAP_SECONDS) {
        reason = "gap_out_of_range";
      } else {
        const baseModel = normalizeBaseModel(curr.model);
        if (baseModel === null) {
          reason = "unsupported_model";
        } else {
          accepted = true;
          observation = {
            model: baseModel,
            route: ROUTE_AGY_CLI,
            gap_seconds: gap,
            cache_hit: 2 * curr.cache_read_tokens > curr.total_tokens,
            read_ratio_band: classifyReadRatioBand(
              curr.cache_read_tokens,
              curr.total_tokens,
            ),
          };
          observations.push(observation);
        }
      }
    }

    const stepCursor = {
      last_step_index: curr.step_index,
      last_epoch: curr.epoch,
      last_model: curr.model,
      last_total_tokens: curr.total_tokens,
      last_settings_hash: currentSettingsHash,
      updated_epoch: nowEpoch,
    };

    evaluations.push({
      step_index: curr.step_index,
      accepted,
      reason,
      payload: accepted && observation !== null ? { observation } : null,
    });

    plan.push({
      step_index: curr.step_index,
      cursor: stepCursor,
      observation: accepted ? observation : null,
    });

    prev = {
      step_index: curr.step_index,
      epoch: curr.epoch,
      model: curr.model,
      total_tokens: curr.total_tokens,
      settings_hash: currentSettingsHash,
    };
  }

  const nextCursor = plan.length > 0 ? plan[plan.length - 1].cursor : null;

  return { evaluations, observations, plan, nextCursor };
}
