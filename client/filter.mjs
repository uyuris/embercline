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

export const SCAN_CHUNK_BYTES = 64 * 1024;
export const MAX_SCAN_BYTES = 8 * 1024 * 1024;
export const MAX_GAP_SECONDS = 3600;
export const MAX_FUTURE_SKEW_SECONDS = 300;
/**
 * Smallest total input of the previous turn that is measured. The last block of about 2,048 tokens
 * is recomputed on every turn, so up to 2 x 2,050 tokens a warm cache cannot serve more than half.
 */
export const MIN_PREVIOUS_TOTAL_INPUT_TOKENS = 4101;

const AGY_CLI_SETTINGS_PATH = ".gemini/antigravity-cli/settings.json";

export const SETTINGS_RELATIVE_PATHS = [
  AGY_CLI_SETTINGS_PATH,
  ".gemini/config/config.json",
  ".gemini/config/hooks.json",
  ".gemini/config/mcp_config.json",
];

/** Top-level keys of the agy CLI settings whose changes keep the prompt cache. */
const CACHE_NEUTRAL_SETTINGS_KEYS = new Set([
  "showFeedbackSurvey",
  "title",
  "trustedWorkspaces",
]);

export const EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh)$/;
export const BASE_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
export const COARSE_REGIONS = ["APAC", "NAM", "EUR", "OTHER"];

const USER_SETTINGS_CHANGE_TAG = "<USER_SETTINGS_CHANGE>";
/** `self` is resolved by the server to the region of the connection. */
const REGION_FILTERS = [...COARSE_REGIONS, "self"];
const REGION_FILTER_SET = new Set(REGION_FILTERS);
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
 * Validates and normalizes CLI weather query arguments (`resolution`, `window`, `model`, `region`, `gap`).
 * @param {Record<string, string | undefined>} params
 * @returns {{
 *   resolution_minutes?: number,
 *   window_minutes?: number,
 *   model?: string,
 *   region?: "APAC" | "NAM" | "EUR" | "OTHER" | "self",
 *   gap_seconds?: number,
 * }}
 */
export function validateWeatherQueryParams(params) {
  /** @type {{
   *   resolution_minutes?: number,
   *   window_minutes?: number,
   *   model?: string,
   *   region?: "APAC" | "NAM" | "EUR" | "OTHER" | "self",
   *   gap_seconds?: number,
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
    if (!REGION_FILTER_SET.has(params.region)) {
      throw new Error(
        `Invalid --region (must be one of: ${REGION_FILTERS.join(", ")}): ${params.region}`,
      );
    }
    query.region = /** @type {"APAC" | "NAM" | "EUR" | "OTHER" | "self"} */ (
      params.region
    );
  }
  if (params.gap !== undefined) {
    query.gap_seconds = parseStrictIntArg(
      params.gap,
      "--gap",
      0,
      MAX_GAP_SECONDS,
    );
  }
  return query;
}

/**
 * Classifies the total input tokens of a turn into the Embercline context_tokens_band.
 * Each lower bound belongs to its band.
 * @param {number} totalTokens
 * @returns {"0_32k" | "32k_128k" | "128k_256k" | "256k_plus"}
 */
export function classifyContextTokensBand(totalTokens) {
  if (totalTokens < 32_000) {
    return "0_32k";
  }
  if (totalTokens < 128_000) {
    return "32k_128k";
  }
  if (totalTokens < 256_000) {
    return "128k_256k";
  }
  return "256k_plus";
}

/**
 * Judges a response against the total input of the previous one: a hit reads more than half of
 * it from the cache.
 * @param {{ total_tokens: number }} prev
 * @param {{ cache_read_tokens: number }} curr
 */
export function measurePair(prev, curr) {
  return {
    cache_hit: 2 * curr.cache_read_tokens > prev.total_tokens,
    context_tokens_band: classifyContextTokensBand(prev.total_tokens),
  };
}

/**
 * Serializes a parsed JSON value without whitespace, with the keys of every object
 * in UTF-16 code unit order.
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return canonicalObject(value, Object.keys(value));
  }
  return JSON.stringify(value);
}

/**
 * @param {object} object
 * @param {string[]} keys
 * @returns {string}
 */
function canonicalObject(object, keys) {
  const record = /** @type {Record<string, unknown>} */ (object);
  const members = keys
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${members.join(",")}}`;
}

/**
 * Canonical form of the agy CLI settings without the cache-neutral top-level keys.
 * Returns null unless the bytes are valid UTF-8 JSON (a BOM is not JSON) with an
 * object at the top level.
 * @param {Buffer} content
 * @returns {string | null}
 */
function canonicalAgyCliSettings(content) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        content,
      ),
    );
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return canonicalObject(
    parsed,
    Object.keys(parsed).filter((key) => !CACHE_NEUTRAL_SETTINGS_KEYS.has(key)),
  );
}

/**
 * Computes a deterministic local-only SHA-256 digest of the 4 agy settings files.
 * Framing: :json:<len>\n<canonical>\n for agy CLI settings holding a JSON object,
 * otherwise :present:<len>\n<bytes>\n / :absent\n / :unreadable\n.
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
    /** @type {Buffer} */
    let content;
    try {
      content = readFileSync(abs);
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
      continue;
    }
    const canonical =
      rel === AGY_CLI_SETTINGS_PATH ? canonicalAgyCliSettings(content) : null;
    if (canonical === null) {
      hash.update(`${rel}:present:${content.length}\n`);
      hash.update(content);
      hash.update("\n");
    } else {
      hash.update(
        `${rel}:json:${Buffer.byteLength(canonical, "utf8")}\n${canonical}\n`,
      );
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
 * @typedef {{
 *   step_index: number,
 *   epoch: number,
 *   model: string,
 *   input_tokens: number,
 *   cache_read_tokens: number,
 *   total_tokens: number,
 *   follows_skipped_row: boolean,
 * }} TranscriptResponse
 *
 * @typedef {{ kind: "response", response: Omit<TranscriptResponse, "follows_skipped_row"> }
 *   | { kind: "settings_change", step_index: number }
 *   | { kind: "skipped" }} TranscriptEvent
 */

/**
 * Parses one complete transcript row. Returns "skipped" for rows that are not JSON objects and for
 * PLANNER_RESPONSE rows lacking a required value, and null for rows irrelevant to observations.
 * @param {string} line
 * @returns {TranscriptEvent | null}
 */
function parseTranscriptRow(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: "skipped" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "skipped" };
  }
  if (parsed.type === "USER_INPUT") {
    return Number.isInteger(parsed.step_index) &&
      containsUserSettingsChange(parsed)
      ? { kind: "settings_change", step_index: parsed.step_index }
      : null;
  }
  if (parsed.type !== "PLANNER_RESPONSE") {
    return null;
  }
  const epoch = parseInstantEpoch(parsed.created_at);
  if (
    epoch === null ||
    !Number.isInteger(parsed.step_index) ||
    typeof parsed.model !== "string" ||
    parsed.model.length === 0 ||
    !Number.isFinite(parsed.input_tokens) ||
    parsed.input_tokens < 0 ||
    !Number.isFinite(parsed.cache_read_tokens) ||
    parsed.cache_read_tokens < 0
  ) {
    return { kind: "skipped" };
  }
  return {
    kind: "response",
    response: {
      step_index: parsed.step_index,
      epoch,
      model: parsed.model,
      input_tokens: parsed.input_tokens,
      cache_read_tokens: parsed.cache_read_tokens,
      total_tokens: parsed.input_tokens + parsed.cache_read_tokens,
    },
  };
}

/**
 * @typedef {{
 *   last_step_index: number,
 *   last_epoch: number,
 *   last_model: string,
 *   last_total_tokens: number,
 * }} CursorPosition
 *
 * @typedef {{
 *   installed_epoch: number,
 *   last_step_index: number,
 *   last_epoch: number,
 * }} EarlierInstall the responses of a conversation up to this position were processed while the
 * state had this `installed_epoch`
 */

/**
 * Checks whether the transcript was truncated or regenerated since the cursor was saved: its last
 * response is at an earlier step than the cursor's, or the responses go back to the cursor's step
 * without containing the response the cursor recorded.
 * @param {Array<Omit<TranscriptResponse, "follows_skipped_row">>} responses in file order, up to the last one
 * @param {CursorPosition} cursor
 * @returns {boolean}
 */
function isRegenerated(responses, cursor) {
  const last = responses.at(-1);
  if (last === undefined) {
    return false;
  }
  return (
    last.step_index < cursor.last_step_index ||
    (responses.some((r) => r.step_index <= cursor.last_step_index) &&
      !responses.some(
        (r) =>
          r.step_index === cursor.last_step_index &&
          r.epoch === cursor.last_epoch &&
          r.model === cursor.last_model &&
          r.total_tokens === cursor.last_total_tokens,
      ))
  );
}

/**
 * Checks whether a response was already processed when the cursor was saved. Step numbers of a
 * regenerated transcript are not comparable with the cursor's, so its responses are told apart by time.
 * @param {Pick<TranscriptResponse, "step_index" | "epoch">} response
 * @param {CursorPosition} cursor
 * @param {boolean} regenerated `regenerated` of the scan
 * @returns {boolean}
 */
export function isProcessedResponse(response, cursor, regenerated) {
  return regenerated
    ? response.epoch <= cursor.last_epoch
    : response.step_index <= cursor.last_step_index;
}

/**
 * Reads `transcript.jsonl` backwards from its end in SCAN_CHUNK_BYTES (64 KiB) steps.
 * Stops at the cursor's response, at a response older than 60 minutes, or at the start of the
 * file, so the amount read follows what was written since then, up to `maxScanBytes`.
 * A transcript regenerated since the cursor was saved is read past the cursor's step.
 * Ignores a partially read leading row and the unterminated trailing row.
 *
 * @param {string} transcriptPath
 * @param {{
 *   cursor: CursorPosition | null,
 *   nowEpoch: number,
 *   coverWindow?: boolean,
 *   maxScanBytes?: number,
 * }} options `coverWindow` reads past the cursor's response to the start of the last 60 minutes.
 * @returns {{
 *   responses: TranscriptResponse[],
 *   settingsChangeSteps: number[],
 *   skippedRows: number,
 *   bytesRead: number,
 *   truncated: boolean,
 *   regenerated: boolean,
 * }} `regenerated`: the transcript no longer continues from the cursor (see `isRegenerated`).
 */
export function scanTranscript(transcriptPath, options) {
  const {
    cursor,
    nowEpoch,
    coverWindow = false,
    maxScanBytes = MAX_SCAN_BYTES,
  } = options;

  /** @type {TranscriptEvent[][]} */
  const blocks = [];
  let bytesRead = 0;
  let position = 0;
  let reachedCursor = false;
  let regenerated = false;

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(transcriptPath, openFlags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(
        `Transcript path is not a regular file: ${transcriptPath}`,
      );
    }
    position = stat.size;
    const floor = Math.max(0, stat.size - maxScanBytes);
    let foundLastNewline = false;
    /** @type {Buffer[]} Read bytes of a row whose start has not been read yet */
    let rowRest = [];

    for (let done = false; !done && position > floor; ) {
      const length = Math.min(SCAN_CHUNK_BYTES, position - floor);
      const chunk = Buffer.allocUnsafe(length);
      position -= length;
      if (readSync(fd, chunk, 0, length, position) !== length) {
        throw new Error(`Transcript shrank while reading: ${transcriptPath}`);
      }
      bytesRead += length;

      let body = chunk;
      if (!foundLastNewline) {
        body = chunk.subarray(0, chunk.lastIndexOf(0x0a) + 1);
        if (body.length === 0) {
          continue;
        }
        foundLastNewline = true;
      }
      const firstRowStart = position === 0 ? 0 : body.indexOf(0x0a) + 1;
      if (position > 0 && firstRowStart === 0) {
        rowRest.unshift(body);
        continue;
      }
      const rows = Buffer.concat([body.subarray(firstRowStart), ...rowRest]);
      rowRest = [body.subarray(0, firstRowStart)];

      /** @type {TranscriptEvent[]} */
      const events = [];
      for (const line of rows.toString("utf8").split("\n")) {
        const event =
          line.trim().length === 0 ? null : parseTranscriptRow(line);
        if (event !== null) {
          events.push(event);
        }
      }
      blocks.push(events);
      const read = events.flatMap((e) =>
        e.kind === "response" ? [e.response] : [],
      );
      if (
        cursor !== null &&
        !reachedCursor &&
        read.some((r) => r.step_index <= cursor.last_step_index)
      ) {
        reachedCursor = true;
        regenerated = isRegenerated(
          blocks
            .toReversed()
            .flat()
            .flatMap((e) => (e.kind === "response" ? [e.response] : [])),
          cursor,
        );
      }
      done =
        (reachedCursor && !regenerated && !coverWindow) ||
        read.some((r) => nowEpoch - r.epoch > MAX_GAP_SECONDS);
    }
  } finally {
    closeSync(fd);
  }

  /** @type {TranscriptResponse[]} */
  const responses = [];
  const settingsChangeSteps = [];
  let skippedRows = 0;
  let follows_skipped_row = false;
  for (const event of blocks.reverse().flat()) {
    if (event.kind === "skipped") {
      skippedRows += 1;
      follows_skipped_row = true;
    } else if (event.kind === "settings_change") {
      settingsChangeSteps.push(event.step_index);
    } else {
      responses.push({ ...event.response, follows_skipped_row });
      follows_skipped_row = false;
    }
  }

  return {
    responses,
    settingsChangeSteps,
    skippedRows,
    bytesRead,
    truncated: position > 0,
    regenerated,
  };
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
 * Seconds from a response to `nowEpoch`; 0 for a response dated in the future.
 * @param {number} responseEpoch
 * @param {number} nowEpoch
 * @returns {number}
 */
export function observationAgeSeconds(responseEpoch, nowEpoch) {
  return Math.max(0, nowEpoch - responseEpoch);
}

/**
 * Compares a turn with the one right before it in the same conversation.
 * @param {{ epoch: number, model: string, total_tokens: number }} prev
 * @param {{ epoch: number, model: string, total_tokens: number }} curr
 * @param {boolean} settingsChanged whether the user changed settings between the two turns
 * @returns {string | null} why the pair cannot be measured, or null if it can
 */
export function findPairExclusion(prev, curr, settingsChanged) {
  if (prev.model !== curr.model) {
    return "model_mismatch";
  }
  if (settingsChanged) {
    return "user_settings_change";
  }
  if (curr.total_tokens < prev.total_tokens || curr.total_tokens <= 0) {
    return "input_tokens_decreased";
  }
  if (prev.total_tokens < MIN_PREVIOUS_TOTAL_INPUT_TOKENS) {
    return "input_too_short";
  }
  const gap = curr.epoch - prev.epoch;
  if (!Number.isInteger(gap) || gap < 0 || gap > MAX_GAP_SECONDS) {
    return "gap_out_of_range";
  }
  return null;
}

/**
 * Evaluates all unprocessed PLANNER_RESPONSE pairs (see `isProcessedResponse`).
 * In a regenerated transcript, the processed responses that remain are only the predecessors of
 * later ones: they are not evaluated, and `plan` has them without an observation so that the
 * cursor moves onto the regenerated transcript even when nothing new follows.
 * Applies the self-inflicted cache-miss exclusions, gap bounds (0..3600), and model format validation.
 * Excludes a pair as `discontinuous` when the response right before it could not be confirmed: a row
 * between them was skipped, or the scan reached neither the cursor's response nor, without a
 * cursor, the start of the file.
 * Excludes a pair as `input_too_short` when the previous total input is below
 * MIN_PREVIOUS_TOTAL_INPUT_TOKENS, whether it was a hit or a miss.
 * Excludes every other unprocessed pair when the settings hash differs from the cursor's.
 * Excludes responses from before `installedEpoch` as `before_install`; the first one after it is
 * still paired with the response right before it. A response that `earlierInstalls` covers is
 * compared with the `installed_epoch` of the first entry that covers it instead.
 * Never includes prompt text, file paths, conversation IDs, user IDs, or settings hashes in observations.
 *
 * @param {Pick<ReturnType<typeof scanTranscript>, "responses" | "settingsChangeSteps" | "truncated" | "regenerated">} scan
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
 *   installedEpoch?: number,
 *   earlierInstalls?: EarlierInstall[],
 * }} options
 * @returns {{
 *   evaluations: Array<{
 *     step_index: number,
 *     accepted: boolean,
 *     reason: string | null,
 *     payload: {
 *       observation: {
 *         model: string,
 *         gap_seconds: number,
 *         age_seconds: number,
 *         cache_hit: boolean,
 *         context_tokens_band: "0_32k" | "32k_128k" | "128k_256k" | "256k_plus",
 *       },
 *     } | null,
 *   }>,
 *   observations: Array<{
 *     model: string,
 *     gap_seconds: number,
 *     age_seconds: number,
 *     cache_hit: boolean,
 *     context_tokens_band: "0_32k" | "32k_128k" | "128k_256k" | "256k_plus",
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
 *       gap_seconds: number,
 *       age_seconds: number,
 *       cache_hit: boolean,
 *       context_tokens_band: "0_32k" | "32k_128k" | "128k_256k" | "256k_plus",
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
  const {
    cursor,
    currentSettingsHash,
    nowEpoch,
    installedEpoch = 0,
    earlierInstalls = [],
  } = options;
  if (typeof nowEpoch !== "number" || !Number.isInteger(nowEpoch)) {
    throw new Error(
      `nowEpoch must be a finite integer Unix epoch in seconds (got ${String(nowEpoch)})`,
    );
  }

  let prev =
    cursor !== null && !scan.regenerated
      ? {
          step_index: cursor.last_step_index,
          epoch: cursor.last_epoch,
          model: cursor.last_model,
          total_tokens: cursor.last_total_tokens,
        }
      : null;
  const settingsHashChanged =
    cursor !== null && cursor.last_settings_hash !== currentSettingsHash;
  let prevConfirmed = cursor === null;

  const evaluations = [];
  const observations = [];
  const plan = [];

  for (const curr of scan.responses) {
    if (
      cursor !== null &&
      isProcessedResponse(curr, cursor, scan.regenerated)
    ) {
      if (scan.regenerated) {
        plan.push({
          step_index: curr.step_index,
          cursor: {
            last_step_index: curr.step_index,
            last_epoch: curr.epoch,
            last_model: curr.model,
            last_total_tokens: curr.total_tokens,
            // Kept so that a settings change is still noticed at the next new response
            last_settings_hash: cursor.last_settings_hash,
            updated_epoch: nowEpoch,
          },
          observation: null,
        });
        prev = curr;
      }
      prevConfirmed = true;
      continue;
    }

    let accepted = false;
    let reason = null;
    let observation = null;
    const beforeInstall =
      curr.epoch <
      (earlierInstalls.find(
        (e) =>
          curr.step_index <= e.last_step_index && curr.epoch <= e.last_epoch,
      )?.installed_epoch ?? installedEpoch);

    if (settingsHashChanged && !beforeInstall) {
      reason = "settings_hash_changed";
    } else if (prev === null && !scan.truncated && !curr.follows_skipped_row) {
      reason = "first_turn";
    } else if (nowEpoch - curr.epoch > MAX_GAP_SECONDS) {
      reason = "stale_observation";
    } else if (beforeInstall) {
      reason = "before_install";
    } else if (curr.epoch - nowEpoch > MAX_FUTURE_SKEW_SECONDS) {
      reason = "future_observation";
    } else if (prev === null || !prevConfirmed || curr.follows_skipped_row) {
      reason = "discontinuous";
    } else {
      reason = findPairExclusion(
        prev,
        curr,
        hasSettingsChangeBetween(
          scan.settingsChangeSteps,
          prev.step_index,
          curr.step_index,
        ),
      );
      const baseModel = normalizeBaseModel(curr.model);
      if (reason === null && baseModel === null) {
        reason = "unsupported_model";
      } else if (reason === null) {
        accepted = true;
        observation = {
          model: baseModel,
          gap_seconds: curr.epoch - prev.epoch,
          age_seconds: observationAgeSeconds(curr.epoch, nowEpoch),
          ...measurePair(prev, curr),
        };
        observations.push(observation);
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
    };
    prevConfirmed = true;
  }

  const nextCursor = plan.length > 0 ? plan[plan.length - 1].cursor : null;

  return { evaluations, observations, plan, nextCursor };
}
