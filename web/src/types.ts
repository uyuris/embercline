export type CoarseRegion = "APAC" | "NAM" | "EUR" | "OTHER";
export type Locale = "en" | "ja";
export type ResolutionMinutes = 1 | 2 | 5 | 10;

export const ALLOWED_RESOLUTIONS: readonly ResolutionMinutes[] = [
  1, 2, 5, 10,
] as const;

export const DEFAULT_RESOLUTION: ResolutionMinutes = 1;
export const WINDOW_MINUTES = 60;

export const COARSE_REGIONS: readonly CoarseRegion[] = [
  "APAC",
  "NAM",
  "EUR",
  "OTHER",
] as const;

export interface WeatherBucket {
  gap_min_seconds: number;
  gap_max_seconds: number;
  hits: number;
  total: number;
  earlier_hits: number;
  earlier_total: number;
  recent_hits: number;
  recent_total: number;
  hit_rate: number | null;
  trend_delta: number | null;
}

export interface WeatherSeries {
  model: string;
  region: CoarseRegion;
  route: string;
  total_samples: number;
  buckets: WeatherBucket[];
}

export interface WeatherSnapshot {
  generated_at: string;
  window_minutes: number;
  resolution_minutes: number;
  filters: {
    model: string | null;
    region: CoarseRegion | null;
    route: string | null;
    gap_seconds: number | null;
    gap_bucket_seconds: [number, number] | null;
  };
  caller_region: CoarseRegion;
  available_models: string[];
  available_regions: CoarseRegion[];
  available_routes: string[];
  total_samples: number;
  evicted_samples: number;
  overall_hit_rate: number | null;
  overall_trend_delta: number | null;
  series: WeatherSeries[];
}

export type ViewState =
  | { kind: "loading" }
  | { kind: "ready"; snapshot: WeatherSnapshot }
  | { kind: "error"; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCoarseRegion(value: unknown): value is CoarseRegion {
  return (
    value === "APAC" || value === "NAM" || value === "EUR" || value === "OTHER"
  );
}

function isNullableNumber(value: unknown): value is number | null {
  return (
    value === null || (typeof value === "number" && Number.isFinite(value))
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isGapBucketSeconds(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    isNonNegativeInteger(value[0]) &&
    isNonNegativeInteger(value[1]) &&
    value[1] > value[0]
  );
}

function parseBucket(raw: unknown, index: number): WeatherBucket {
  if (!isRecord(raw)) {
    throw new Error(`Invalid bucket at index ${index}: expected object`);
  }
  const {
    gap_min_seconds,
    gap_max_seconds,
    hits,
    total,
    earlier_hits,
    earlier_total,
    recent_hits,
    recent_total,
    hit_rate,
    trend_delta,
  } = raw;
  if (
    !isNonNegativeInteger(gap_min_seconds) ||
    !isNonNegativeInteger(gap_max_seconds) ||
    gap_max_seconds <= gap_min_seconds ||
    !isNonNegativeInteger(hits) ||
    !isNonNegativeInteger(total) ||
    !isNonNegativeInteger(earlier_hits) ||
    !isNonNegativeInteger(earlier_total) ||
    !isNonNegativeInteger(recent_hits) ||
    !isNonNegativeInteger(recent_total) ||
    !isNullableNumber(hit_rate) ||
    !isNullableNumber(trend_delta)
  ) {
    throw new Error(`Invalid bucket fields at index ${index}`);
  }
  return {
    gap_min_seconds,
    gap_max_seconds,
    hits,
    total,
    earlier_hits,
    earlier_total,
    recent_hits,
    recent_total,
    hit_rate,
    trend_delta,
  };
}

function parseSeries(raw: unknown, index: number): WeatherSeries {
  if (!isRecord(raw)) {
    throw new Error(`Invalid series at index ${index}: expected object`);
  }
  const { model, region, route, total_samples, buckets } = raw;
  if (
    typeof model !== "string" ||
    !isCoarseRegion(region) ||
    typeof route !== "string" ||
    !isNonNegativeInteger(total_samples) ||
    !Array.isArray(buckets)
  ) {
    throw new Error(`Invalid series metadata at index ${index}`);
  }

  return {
    model,
    region,
    route,
    total_samples,
    buckets: buckets.map((bucket, bucketIdx) => parseBucket(bucket, bucketIdx)),
  };
}

export function parseWeatherSnapshot(raw: unknown): WeatherSnapshot {
  if (!isRecord(raw)) {
    throw new Error("Invalid weather payload: expected object");
  }
  const {
    generated_at,
    window_minutes,
    resolution_minutes,
    filters,
    caller_region,
    available_models,
    available_regions,
    available_routes,
    total_samples,
    evicted_samples,
    overall_hit_rate,
    overall_trend_delta,
    series,
  } = raw;

  if (
    typeof generated_at !== "string" ||
    !isNonNegativeInteger(window_minutes) ||
    !isNonNegativeInteger(resolution_minutes) ||
    !isRecord(filters) ||
    !isCoarseRegion(caller_region) ||
    !Array.isArray(available_models) ||
    !Array.isArray(available_regions) ||
    !Array.isArray(available_routes) ||
    !isNonNegativeInteger(total_samples) ||
    !isNonNegativeInteger(evicted_samples) ||
    !isNullableNumber(overall_hit_rate) ||
    !isNullableNumber(overall_trend_delta) ||
    !Array.isArray(series)
  ) {
    throw new Error("Invalid weather payload: missing required fields");
  }

  const filterModel = filters.model;
  const filterRegion = filters.region;
  const filterRoute = filters.route;
  const filterGapSeconds = filters.gap_seconds;
  const filterGapBucketSeconds = filters.gap_bucket_seconds;
  if (
    (filterModel !== null && typeof filterModel !== "string") ||
    (filterRegion !== null && !isCoarseRegion(filterRegion)) ||
    (filterRoute !== null && typeof filterRoute !== "string") ||
    (filterGapSeconds !== null && !isNonNegativeInteger(filterGapSeconds)) ||
    (filterGapBucketSeconds !== null &&
      !isGapBucketSeconds(filterGapBucketSeconds)) ||
    (filterGapSeconds === null) !== (filterGapBucketSeconds === null)
  ) {
    throw new Error("Invalid weather payload: malformed filters");
  }

  if (!available_models.every((m): m is string => typeof m === "string")) {
    throw new Error("Invalid weather payload: malformed available_models");
  }
  if (!available_regions.every(isCoarseRegion)) {
    throw new Error("Invalid weather payload: malformed available_regions");
  }
  if (!available_routes.every((r): r is string => typeof r === "string")) {
    throw new Error("Invalid weather payload: malformed available_routes");
  }

  return {
    generated_at,
    window_minutes,
    resolution_minutes,
    filters: {
      model: filterModel,
      region: filterRegion,
      route: filterRoute,
      gap_seconds: filterGapSeconds,
      gap_bucket_seconds: filterGapBucketSeconds,
    },
    caller_region,
    available_models,
    available_regions,
    available_routes,
    total_samples,
    evicted_samples,
    overall_hit_rate,
    overall_trend_delta,
    series: series.map((item, idx) => parseSeries(item, idx)),
  };
}
