import {
  COARSE_REGIONS,
  type CoarseRegion,
  type NormalizedObservation,
  type ObservationError,
  READ_RATIO_BANDS,
  type ReadRatioBand,
  type WeatherQuery,
} from "./types.ts";

export const EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh)$/;
export const BASE_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
export const ROUTE_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const UNSIGNED_INT_RE = /^\d+$/;

export const DEFAULT_ROUTE = "custom";
export const MAX_BATCH_OBSERVATIONS = 64;
/**
 * Smallest `previous_total_input_tokens` accepted. The last block of about 2,048 tokens is
 * recomputed on every turn, so up to 2 x 2,050 tokens a warm cache cannot serve more than half.
 */
export const MIN_PREVIOUS_TOTAL_INPUT_TOKENS = 4101;

const ALLOWED_POST_BODY_KEYS: ReadonlySet<string> = new Set([
  "observation",
  "observations",
  "query",
  "dry_run",
]);
/** Token counts of an observation; any of them requires all of them. */
const TOKEN_FIELDS = [
  "previous_total_input_tokens",
  "total_input_tokens",
  "cache_read_tokens",
] as const;
const TOKENS_TOGETHER_REASON =
  "is required: previous_total_input_tokens, total_input_tokens, and cache_read_tokens must be provided together";
const ALLOWED_OBSERVATION_KEYS: ReadonlySet<string> = new Set([
  "model",
  "route",
  "gap_seconds",
  "age_seconds",
  "cache_hit",
  "read_ratio_band",
  ...TOKEN_FIELDS,
]);
/** Names of the weather query, shared by the GET search params and the POST `query`. */
const ALLOWED_QUERY_KEYS: ReadonlySet<string> = new Set([
  "resolution_minutes",
  "window_minutes",
  "model",
  "region",
  "route",
  "gap_seconds",
]);
const MAX_ECHOED_NAME_LENGTH = 40;
const READ_RATIO_BAND_SET: ReadonlySet<string> = new Set(READ_RATIO_BANDS);
const COARSE_REGION_SET: ReadonlySet<string> = new Set(COARSE_REGIONS);
const SELF_REGION = "self";

export const DEFAULT_RESOLUTION_MINUTES = 1;
export const DEFAULT_WINDOW_MINUTES = 60;

export class ValidationError extends Error {
  readonly status = 400;
  readonly code = "invalid_request";

  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/** A field that does not meet `reason`. Neither part may contain a submitted value. */
class FieldError extends ValidationError {
  readonly reason: string;

  constructor(field: string, reason: string) {
    super(`${field} ${reason}`);
    this.reason = reason;
  }
}

/** Lists every invalid field of every observation in the request. */
export class ObservationsError extends ValidationError {
  readonly errors: ObservationError[];

  constructor(
    first: ObservationError,
    errors: ObservationError[],
    total: number,
  ) {
    const invalid = new Set(errors.map((error) => error.index)).size;
    super(
      `Invalid observations: ${invalid} of ${total}. First: index ${first.index}, ${first.field}: ${first.reason}`,
    );
    this.errors = errors;
  }
}

export function normalizeBaseModel(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new FieldError("model", "must be a non-empty string");
  }
  const normalized = raw.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, "");
  if (!BASE_MODEL_RE.test(normalized)) {
    throw new FieldError(
      "model",
      "must match /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/",
    );
  }
  return normalized;
}

export function resolveCoarseRegion(cfContinent?: unknown): CoarseRegion {
  if (cfContinent === "AS" || cfContinent === "OC") {
    return "APAC";
  }
  if (cfContinent === "NA") {
    return "NAM";
  }
  if (cfContinent === "EU") {
    return "EUR";
  }
  return "OTHER";
}

function validateRoute(raw: unknown): string {
  if (typeof raw !== "string" || !ROUTE_RE.test(raw)) {
    throw new FieldError("route", "must match /^[a-z0-9][a-z0-9._-]{1,31}$/");
  }
  return raw;
}

/** Accepts a region name, or `self` for the region of the connection. */
function validateRegionFilter(
  raw: unknown,
  callerRegion: CoarseRegion,
): CoarseRegion {
  if (raw === SELF_REGION) {
    return callerRegion;
  }
  if (typeof raw !== "string" || !COARSE_REGION_SET.has(raw)) {
    throw new ValidationError(
      `region must be one of: ${COARSE_REGIONS.join(", ")}, ${SELF_REGION}`,
    );
  }
  return raw as CoarseRegion;
}

function validateIntegerInRange(
  raw: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < min ||
    raw > max
  ) {
    throw new FieldError(field, `must be an integer between ${min} and ${max}`);
  }
  return raw;
}

function parseStrictIntParam(
  raw: string,
  field: string,
  min: number,
  max: number,
): number {
  if (!UNSIGNED_INT_RE.test(raw)) {
    throw new FieldError(field, `must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(raw);
  return validateIntegerInRange(parsed, field, min, max);
}

function assertPlainObject(
  value: unknown,
  field: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new FieldError(field, "must be a JSON object");
  }
  return value as Record<string, unknown>;
}

/** Names the allowed fields, not the unknown one: it may contain anything the client sent. */
function assertKnownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  subject: string,
): void {
  if (Object.keys(obj).some((key) => !allowed.has(key))) {
    throw new ValidationError(
      `${subject} contains an unknown field; allowed fields: ${[...allowed].join(", ")}`,
    );
  }
}

/** Names the first unknown key, cut to a bounded length of printable ASCII, and the allowed ones. */
function assertKnownQueryKeys(keys: Iterable<string>): void {
  for (const key of keys) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      const name = key.slice(0, MAX_ECHOED_NAME_LENGTH).replace(/[^ -~]/g, "?");
      throw new ValidationError(
        `unknown query field "${name}"; allowed fields: ${[...ALLOWED_QUERY_KEYS].join(", ")}`,
      );
    }
  }
}

function validateSafeInteger(
  raw: unknown,
  field: string,
  min: number,
  reason: string,
): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min) {
    throw new FieldError(field, reason);
  }
  return raw;
}

function validateCacheHit(raw: unknown): boolean {
  if (typeof raw !== "boolean") {
    throw new FieldError("cache_hit", "must be a boolean");
  }
  return raw;
}

/** Cache reads relative to the previous turn's total input; reads beyond it are "75_100". */
function classifyReadRatioBandFromTokens(
  cacheReadTokens: bigint,
  previousTotalTokens: bigint,
): ReadRatioBand {
  if (cacheReadTokens <= 0n) {
    return "0";
  }
  if (4n * cacheReadTokens < previousTotalTokens) {
    return "1_25";
  }
  if (2n * cacheReadTokens <= previousTotalTokens) {
    return "25_50";
  }
  if (4n * cacheReadTokens < 3n * previousTotalTokens) {
    return "50_75";
  }
  return "75_100";
}

function validateReadRatioBand(raw: unknown): ReadRatioBand {
  if (typeof raw !== "string" || !READ_RATIO_BAND_SET.has(raw)) {
    throw new FieldError(
      "read_ratio_band",
      `must be one of: ${READ_RATIO_BANDS.join(", ")}`,
    );
  }
  return raw as ReadRatioBand;
}

/** Minute slot (0..59) an elapsed time belongs to; 3600 seconds falls into the last minute. */
export function gapMinuteFromSeconds(gapSeconds: number): number {
  return gapSeconds === 3600 ? 59 : Math.floor(gapSeconds / 60);
}

/**
 * Checks every field of one observation. Reports each invalid field once through `report`
 * and returns null if there was any. Conditions across fields are checked only when each
 * of those fields is valid by itself.
 */
function normalizeObservation(
  raw: unknown,
  callerRegion: CoarseRegion,
  report: (field: ObservationError["field"], reason: string) => void,
): NormalizedObservation | null {
  let valid = true;
  const reject = (field: ObservationError["field"], reason: string): null => {
    valid = false;
    report(field, reason);
    return null;
  };
  const check = <T>(
    field: ObservationError["field"],
    validate: () => T,
  ): T | null => {
    try {
      return validate();
    } catch (err) {
      if (err instanceof FieldError) {
        return reject(field, err.reason);
      }
      throw err;
    }
  };

  const obj = check("observation", () => assertPlainObject(raw, "observation"));
  if (obj === null) {
    return null;
  }
  if (Object.keys(obj).some((key) => !ALLOWED_OBSERVATION_KEYS.has(key))) {
    reject(
      "unknown",
      "fields that are not part of an observation are not allowed",
    );
  }
  const model = check("model", () => normalizeBaseModel(obj.model));
  const route =
    obj.route === undefined
      ? DEFAULT_ROUTE
      : check("route", () => validateRoute(obj.route));
  const gapSeconds = check("gap_seconds", () =>
    validateIntegerInRange(obj.gap_seconds, "gap_seconds", 0, 3600),
  );
  const ageSeconds =
    obj.age_seconds === undefined
      ? 0
      : check("age_seconds", () =>
          validateIntegerInRange(obj.age_seconds, "age_seconds", 0, 3600),
        );

  const usesTokens = TOKEN_FIELDS.some((field) => obj[field] !== undefined);
  let tokenBand: ReadRatioBand | null = null;
  let tokenHit: boolean | null = null;
  if (usesTokens) {
    const checkTokens = (
      field: (typeof TOKEN_FIELDS)[number],
      min: number,
      reason: string,
    ): number | null =>
      obj[field] === undefined
        ? reject(field, TOKENS_TOGETHER_REASON)
        : check(field, () =>
            validateSafeInteger(obj[field], field, min, reason),
          );
    const previousTotal = checkTokens(
      "previous_total_input_tokens",
      MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
      `must be an integer greater than or equal to ${MIN_PREVIOUS_TOTAL_INPUT_TOKENS}`,
    );
    const total = checkTokens(
      "total_input_tokens",
      1,
      "must be a positive integer",
    );
    const cacheRead = checkTokens(
      "cache_read_tokens",
      0,
      "must be a non-negative integer",
    );
    if (previousTotal !== null && total !== null && total < previousTotal) {
      reject(
        "total_input_tokens",
        "must not be less than previous_total_input_tokens",
      );
    }
    if (total !== null && cacheRead !== null && cacheRead > total) {
      reject("cache_read_tokens", "must not exceed total_input_tokens");
    }
    if (previousTotal !== null && total !== null && cacheRead !== null) {
      tokenHit = 2n * BigInt(cacheRead) > BigInt(previousTotal);
      tokenBand = classifyReadRatioBandFromTokens(
        BigInt(cacheRead),
        BigInt(previousTotal),
      );
    }
  }

  let cacheHit = tokenHit;
  if (obj.cache_hit !== undefined) {
    cacheHit = check("cache_hit", () => validateCacheHit(obj.cache_hit));
    if (cacheHit !== null && tokenHit !== null && cacheHit !== tokenHit) {
      reject("cache_hit", "must be consistent with the token counts");
    }
  } else if (!usesTokens) {
    reject(
      "cache_hit",
      "is required unless previous_total_input_tokens, total_input_tokens, and cache_read_tokens are provided",
    );
  }

  let readRatioBand = tokenBand;
  if (obj.read_ratio_band !== undefined) {
    readRatioBand = check("read_ratio_band", () =>
      validateReadRatioBand(obj.read_ratio_band),
    );
    if (readRatioBand !== null) {
      if (tokenBand !== null && readRatioBand !== tokenBand) {
        reject("read_ratio_band", "must be consistent with the token counts");
      } else if (!usesTokens && cacheHit !== null) {
        const isHighBand =
          readRatioBand === "50_75" || readRatioBand === "75_100";
        if (cacheHit !== isHighBand) {
          reject("read_ratio_band", "must be consistent with cache_hit");
        }
      }
    }
  } else if (!usesTokens && cacheHit !== null) {
    readRatioBand = cacheHit ? "75_100" : "0";
  }

  if (
    !valid ||
    model === null ||
    route === null ||
    gapSeconds === null ||
    ageSeconds === null ||
    cacheHit === null ||
    readRatioBand === null
  ) {
    return null;
  }
  return {
    model,
    region: callerRegion,
    route,
    read_ratio_band: readRatioBand,
    gap_seconds: gapSeconds,
    gap_minute: gapMinuteFromSeconds(gapSeconds),
    age_seconds: ageSeconds,
    cache_hit: cacheHit,
  };
}

/** Checks every observation, and throws one ObservationsError listing all invalid fields. */
export function validateObservations(
  items: readonly unknown[],
  callerRegion: CoarseRegion,
): NormalizedObservation[] {
  const errors: ObservationError[] = [];
  const observations: NormalizedObservation[] = [];
  for (const [index, item] of items.entries()) {
    const observation = normalizeObservation(
      item,
      callerRegion,
      (field, reason) => errors.push({ index, field, reason }),
    );
    if (observation !== null) {
      observations.push(observation);
    }
  }
  const first = errors[0];
  if (first !== undefined) {
    throw new ObservationsError(first, errors, items.length);
  }
  return observations;
}

/** Checks everything outside the observations first, then the observations. */
export function validateObservationRequestBody(
  raw: unknown,
  callerRegion: CoarseRegion,
): {
  observations: NormalizedObservation[];
  query: WeatherQuery | null;
  dryRun: boolean;
} {
  const obj = assertPlainObject(raw, "Request body");
  assertKnownKeys(obj, ALLOWED_POST_BODY_KEYS, "Request body");

  if (obj.dry_run !== undefined && typeof obj.dry_run !== "boolean") {
    throw new ValidationError("dry_run must be a boolean");
  }
  const dryRun = obj.dry_run === true;

  const hasSingle = obj.observation !== undefined;
  const hasBatch = obj.observations !== undefined;
  if (hasSingle === hasBatch) {
    throw new ValidationError(
      "Request body must specify exactly one of observation or observations",
    );
  }

  let items: unknown[];
  if (hasSingle) {
    items = [obj.observation];
  } else {
    if (!Array.isArray(obj.observations)) {
      throw new ValidationError("observations must be a JSON array");
    }
    if (
      obj.observations.length < 1 ||
      obj.observations.length > MAX_BATCH_OBSERVATIONS
    ) {
      throw new ValidationError(
        `observations must contain between 1 and ${MAX_BATCH_OBSERVATIONS} items`,
      );
    }
    items = obj.observations;
  }

  const query =
    obj.query === undefined
      ? null
      : validateWeatherQueryFromJson(obj.query, callerRegion);
  return {
    observations: validateObservations(items, callerRegion),
    query,
    dryRun,
  };
}

export function validateWeatherQueryFromJson(
  raw: unknown,
  callerRegion: CoarseRegion,
): WeatherQuery {
  if (raw === undefined) {
    return {
      resolution_minutes: DEFAULT_RESOLUTION_MINUTES,
      window_minutes: DEFAULT_WINDOW_MINUTES,
    };
  }
  const obj = assertPlainObject(raw, "query");
  assertKnownQueryKeys(Object.keys(obj));
  const resolutionMinutes =
    obj.resolution_minutes === undefined
      ? DEFAULT_RESOLUTION_MINUTES
      : validateIntegerInRange(
          obj.resolution_minutes,
          "resolution_minutes",
          1,
          10,
        );
  const windowMinutes =
    obj.window_minutes === undefined
      ? DEFAULT_WINDOW_MINUTES
      : validateIntegerInRange(obj.window_minutes, "window_minutes", 5, 60);

  const query: WeatherQuery = {
    resolution_minutes: resolutionMinutes,
    window_minutes: windowMinutes,
  };

  if (obj.model !== undefined) {
    query.model = normalizeBaseModel(obj.model);
  }
  if (obj.region !== undefined) {
    query.region = validateRegionFilter(obj.region, callerRegion);
  }
  if (obj.route !== undefined) {
    query.route = validateRoute(obj.route);
  }
  if (obj.gap_seconds !== undefined) {
    query.gap_seconds = validateIntegerInRange(
      obj.gap_seconds,
      "gap_seconds",
      0,
      3600,
    );
  }
  return query;
}

export function validateWeatherQueryFromSearchParams(
  params: URLSearchParams,
  callerRegion: CoarseRegion,
): WeatherQuery {
  assertKnownQueryKeys(params.keys());
  const resolutionRaw = params.get("resolution_minutes");
  const windowRaw = params.get("window_minutes");
  const modelRaw = params.get("model");
  const regionRaw = params.get("region");
  const routeRaw = params.get("route");
  const gapRaw = params.get("gap_seconds");

  const query: WeatherQuery = {
    resolution_minutes:
      resolutionRaw === null
        ? DEFAULT_RESOLUTION_MINUTES
        : parseStrictIntParam(resolutionRaw, "resolution_minutes", 1, 10),
    window_minutes:
      windowRaw === null
        ? DEFAULT_WINDOW_MINUTES
        : parseStrictIntParam(windowRaw, "window_minutes", 5, 60),
  };

  if (modelRaw !== null) {
    query.model = normalizeBaseModel(modelRaw);
  }
  if (regionRaw !== null) {
    query.region = validateRegionFilter(regionRaw, callerRegion);
  }
  if (routeRaw !== null) {
    query.route = validateRoute(routeRaw);
  }
  if (gapRaw !== null) {
    query.gap_seconds = parseStrictIntParam(gapRaw, "gap_seconds", 0, 3600);
  }
  return query;
}
