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

const ALLOWED_POST_BODY_KEYS: ReadonlySet<string> = new Set([
  "observation",
  "query",
]);
const ALLOWED_OBSERVATION_KEYS: ReadonlySet<string> = new Set([
  "model",
  "route",
  "gap_seconds",
  "cache_hit",
  "read_ratio_band",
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
  const route = validateRoute(obj.route);

  if (
    typeof obj.read_ratio_band !== "string" ||
    !READ_RATIO_BAND_SET.has(obj.read_ratio_band)
  ) {
    throw new ValidationError(
      `read_ratio_band must be one of: ${READ_RATIO_BANDS.join(", ")}`,
    );
  }
  const readRatioBand = obj.read_ratio_band as ReadRatioBand;

  const gapSeconds = validateIntegerInRange(
    obj.gap_seconds,
    "gap_seconds",
    0,
    3600,
  );
  if (typeof obj.cache_hit !== "boolean") {
    throw new ValidationError("cache_hit must be a boolean");
  }
  const isHighBand = readRatioBand === "50_75" || readRatioBand === "75_100";
  if (obj.cache_hit !== isHighBand) {
    throw new ValidationError(
      `cache_hit (${String(obj.cache_hit)}) is inconsistent with read_ratio_band (${readRatioBand})`,
    );
  }

  return {
    model,
    region: resolveCoarseRegion(cfContinent),
    route,
    read_ratio_band: readRatioBand,
    gap_seconds: gapSeconds,
    gap_minute: gapSeconds === 3600 ? 59 : Math.floor(gapSeconds / 60),
    cache_hit: obj.cache_hit,
  };
}

export function validateObservationRequestBody(
  raw: unknown,
  cfContinent?: unknown,
): { observation: NormalizedObservation; query: WeatherQuery } {
  const obj = assertPlainObject(raw, "Request body");
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_POST_BODY_KEYS.has(key)) {
      throw new ValidationError(`unknown request field: ${key}`);
    }
  }
  const observation = validateObservationInput(obj.observation, cfContinent);
  const query = validateWeatherQueryFromJson(obj.query);
  return { observation, query };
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
