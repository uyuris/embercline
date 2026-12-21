import {
  COARSE_REGIONS,
  type CoarseRegion,
  type NormalizedObservation,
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

const ALLOWED_POST_BODY_KEYS: ReadonlySet<string> = new Set([
  "observation",
  "observations",
  "query",
]);
const ALLOWED_OBSERVATION_KEYS: ReadonlySet<string> = new Set([
  "model",
  "route",
  "gap_seconds",
  "cache_hit",
  "read_ratio_band",
  "input_tokens",
  "cache_read_tokens",
]);
const ALLOWED_JSON_QUERY_KEYS: ReadonlySet<string> = new Set([
  "resolution_minutes",
  "window_minutes",
  "model",
  "region",
  "route",
]);
const ALLOWED_SEARCH_PARAM_KEYS: ReadonlySet<string> = new Set([
  "resolution",
  "window",
  "model",
  "region",
  "route",
]);
const READ_RATIO_BAND_SET: ReadonlySet<string> = new Set(READ_RATIO_BANDS);
const COARSE_REGION_SET: ReadonlySet<string> = new Set(COARSE_REGIONS);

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

export function normalizeBaseModel(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ValidationError("model must be a non-empty string");
  }
  const normalized = raw.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, "");
  if (!BASE_MODEL_RE.test(normalized)) {
    throw new ValidationError(
      "model must match /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/",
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
    throw new ValidationError("route must match /^[a-z0-9][a-z0-9._-]{1,31}$/");
  }
  return raw;
}

function validateCoarseRegionFilter(raw: unknown): CoarseRegion {
  if (typeof raw !== "string" || !COARSE_REGION_SET.has(raw)) {
    throw new ValidationError(
      `region must be one of: ${COARSE_REGIONS.join(", ")}`,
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
    throw new ValidationError(
      `${field} must be an integer between ${min} and ${max}`,
    );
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
    throw new ValidationError(
      `${field} must be an integer between ${min} and ${max}`,
    );
  }
  const parsed = Number(raw);
  return validateIntegerInRange(parsed, field, min, max);
}

function assertPlainObject(
  value: unknown,
  field: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError(`${field} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function validateNonNegativeSafeInt(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new ValidationError(`${field} must be a non-negative integer`);
  }
  return raw;
}

function classifyReadRatioBandFromTokens(
  cacheReadTokens: bigint,
  totalTokens: bigint,
): ReadRatioBand {
  if (cacheReadTokens <= 0n) {
    return "0";
  }
  if (4n * cacheReadTokens < totalTokens) {
    return "1_25";
  }
  if (2n * cacheReadTokens <= totalTokens) {
    return "25_50";
  }
  if (4n * cacheReadTokens < 3n * totalTokens) {
    return "50_75";
  }
  return "75_100";
}

function validateReadRatioBand(raw: unknown): ReadRatioBand {
  if (typeof raw !== "string" || !READ_RATIO_BAND_SET.has(raw)) {
    throw new ValidationError(
      `read_ratio_band must be one of: ${READ_RATIO_BANDS.join(", ")}`,
    );
  }
  return raw as ReadRatioBand;
}

export function validateObservationInput(
  raw: unknown,
  cfContinent?: unknown,
): NormalizedObservation {
  const obj = assertPlainObject(raw, "observation");
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_OBSERVATION_KEYS.has(key)) {
      throw new ValidationError(`unknown observation field: ${key}`);
    }
  }
  const model = normalizeBaseModel(obj.model);
  const route =
    obj.route === undefined ? DEFAULT_ROUTE : validateRoute(obj.route);
  const gapSeconds = validateIntegerInRange(
    obj.gap_seconds,
    "gap_seconds",
    0,
    3600,
  );

  const hasInputTokens = obj.input_tokens !== undefined;
  const hasCacheReadTokens = obj.cache_read_tokens !== undefined;
  const hasCacheHit = obj.cache_hit !== undefined;
  const hasReadRatioBand = obj.read_ratio_band !== undefined;

  let cacheHit: boolean;
  let readRatioBand: ReadRatioBand;

  if (hasInputTokens || hasCacheReadTokens) {
    if (!hasInputTokens || !hasCacheReadTokens) {
      throw new ValidationError(
        "input_tokens and cache_read_tokens must both be provided together",
      );
    }
    const inputTokens = validateNonNegativeSafeInt(
      obj.input_tokens,
      "input_tokens",
    );
    const cacheReadTokens = validateNonNegativeSafeInt(
      obj.cache_read_tokens,
      "cache_read_tokens",
    );
    const totalTokens = BigInt(inputTokens) + BigInt(cacheReadTokens);
    if (totalTokens <= 0n) {
      throw new ValidationError(
        "input_tokens + cache_read_tokens must be greater than 0",
      );
    }
    const readBig = BigInt(cacheReadTokens);
    cacheHit = 2n * readBig > totalTokens;
    readRatioBand = classifyReadRatioBandFromTokens(readBig, totalTokens);

    if (hasCacheHit) {
      if (typeof obj.cache_hit !== "boolean") {
        throw new ValidationError("cache_hit must be a boolean");
      }
      if (obj.cache_hit !== cacheHit) {
        throw new ValidationError(
          `cache_hit (${String(obj.cache_hit)}) is inconsistent with token counts`,
        );
      }
    }
    if (hasReadRatioBand) {
      const providedBand = validateReadRatioBand(obj.read_ratio_band);
      if (providedBand !== readRatioBand) {
        throw new ValidationError(
          `read_ratio_band (${providedBand}) is inconsistent with token counts (${readRatioBand})`,
        );
      }
    }
  } else {
    if (typeof obj.cache_hit !== "boolean") {
      throw new ValidationError(
        "observation requires cache_hit (boolean) or both input_tokens and cache_read_tokens",
      );
    }
    cacheHit = obj.cache_hit;
    if (hasReadRatioBand) {
      readRatioBand = validateReadRatioBand(obj.read_ratio_band);
      const isHighBand =
        readRatioBand === "50_75" || readRatioBand === "75_100";
      if (cacheHit !== isHighBand) {
        throw new ValidationError(
          `cache_hit (${String(cacheHit)}) is inconsistent with read_ratio_band (${readRatioBand})`,
        );
      }
    } else {
      readRatioBand = cacheHit ? "75_100" : "0";
    }
  }

  return {
    model,
    region: resolveCoarseRegion(cfContinent),
    route,
    read_ratio_band: readRatioBand,
    gap_seconds: gapSeconds,
    gap_minute: gapSeconds === 3600 ? 59 : Math.floor(gapSeconds / 60),
    cache_hit: cacheHit,
  };
}

export function validateObservationRequestBody(
  raw: unknown,
  cfContinent?: unknown,
): { observations: NormalizedObservation[]; query: WeatherQuery | null } {
  const obj = assertPlainObject(raw, "Request body");
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_POST_BODY_KEYS.has(key)) {
      throw new ValidationError(`unknown request field: ${key}`);
    }
  }

  const hasSingle = obj.observation !== undefined;
  const hasBatch = obj.observations !== undefined;
  if (hasSingle === hasBatch) {
    throw new ValidationError(
      "Request body must specify exactly one of observation or observations",
    );
  }

  let observations: NormalizedObservation[];
  if (hasSingle) {
    observations = [validateObservationInput(obj.observation, cfContinent)];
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
    observations = obj.observations.map((item) =>
      validateObservationInput(item, cfContinent),
    );
  }

  const query =
    obj.query === undefined ? null : validateWeatherQueryFromJson(obj.query);
  return { observations, query };
}

export function validateWeatherQueryFromJson(raw: unknown): WeatherQuery {
  if (raw === undefined) {
    return {
      resolution_minutes: DEFAULT_RESOLUTION_MINUTES,
      window_minutes: DEFAULT_WINDOW_MINUTES,
    };
  }
  const obj = assertPlainObject(raw, "query");
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_JSON_QUERY_KEYS.has(key)) {
      throw new ValidationError(`unknown query field: ${key}`);
    }
  }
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
    query.region = validateCoarseRegionFilter(obj.region);
  }
  if (obj.route !== undefined) {
    query.route = validateRoute(obj.route);
  }
  return query;
}

export function validateWeatherQueryFromSearchParams(
  params: URLSearchParams,
): WeatherQuery {
  for (const key of params.keys()) {
    if (!ALLOWED_SEARCH_PARAM_KEYS.has(key)) {
      throw new ValidationError(`unknown query parameter: ${key}`);
    }
  }
  const resolutionRaw = params.get("resolution");
  const windowRaw = params.get("window");
  const modelRaw = params.get("model");
  const regionRaw = params.get("region");
  const routeRaw = params.get("route");

  const query: WeatherQuery = {
    resolution_minutes:
      resolutionRaw === null
        ? DEFAULT_RESOLUTION_MINUTES
        : parseStrictIntParam(resolutionRaw, "resolution", 1, 10),
    window_minutes:
      windowRaw === null
        ? DEFAULT_WINDOW_MINUTES
        : parseStrictIntParam(windowRaw, "window", 5, 60),
  };

  if (modelRaw !== null) {
    query.model = normalizeBaseModel(modelRaw);
  }
  if (regionRaw !== null) {
    query.region = validateCoarseRegionFilter(regionRaw);
  }
  if (routeRaw !== null) {
    query.route = validateRoute(routeRaw);
  }
  return query;
}
