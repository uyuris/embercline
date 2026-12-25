export type CoarseRegion = "APAC" | "NAM" | "EUR" | "OTHER";
export type ContextTokensBand =
  "0_32k" | "32k_128k" | "128k_256k" | "256k_plus";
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

/** Ranges of the total input tokens of the previous turn, in ascending order. */
export const CONTEXT_TOKENS_BANDS: readonly ContextTokensBand[] = [
  "0_32k",
  "32k_128k",
  "128k_256k",
  "256k_plus",
] as const;

export interface WeatherBucket {
  gap_min_seconds: number;
  gap_max_seconds: number;
  hits: number;
  total: number;
  hit_rate: number | null;
}

export interface WeatherSeries {
  model: string;
  region: CoarseRegion;
  total_samples: number;
  buckets: WeatherBucket[];
}

export interface WeatherContextSeries {
  model: string;
  context_tokens_band: ContextTokensBand;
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
    gap_seconds: number | null;
    gap_bucket_seconds: [number, number] | null;
  };
  caller_region: CoarseRegion;
  available_models: string[];
  available_regions: CoarseRegion[];
  total_samples: number;
  evicted_samples: number;
  evicted_context_samples: number;
  gap_hit_rate: number | null;
  series: WeatherSeries[];
  context_series: WeatherContextSeries[];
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

function isContextTokensBand(value: unknown): value is ContextTokensBand {
  return CONTEXT_TOKENS_BANDS.some((band) => band === value);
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
  const { gap_min_seconds, gap_max_seconds, hits, total, hit_rate } = raw;
  if (
    !isNonNegativeInteger(gap_min_seconds) ||
    !isNonNegativeInteger(gap_max_seconds) ||
    gap_max_seconds <= gap_min_seconds ||
    !isNonNegativeInteger(hits) ||
    !isNonNegativeInteger(total) ||
    !isNullableNumber(hit_rate)
  ) {
    throw new Error(`Invalid bucket fields at index ${index}`);
  }
  return {
    gap_min_seconds,
    gap_max_seconds,
    hits,
    total,
    hit_rate,
  };
}

function parseSeries(raw: unknown, index: number): WeatherSeries {
  if (!isRecord(raw)) {
    throw new Error(`Invalid series at index ${index}: expected object`);
  }
  const { model, region, total_samples, buckets } = raw;
  if (
    typeof model !== "string" ||
    !isCoarseRegion(region) ||
    !isNonNegativeInteger(total_samples) ||
    !Array.isArray(buckets)
  ) {
    throw new Error(`Invalid series metadata at index ${index}`);
  }

  return {
    model,
    region,
    total_samples,
    buckets: buckets.map((bucket, bucketIdx) => parseBucket(bucket, bucketIdx)),
  };
}

function parseContextSeries(raw: unknown, index: number): WeatherContextSeries {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid context series at index ${index}: expected object`,
    );
  }
  const { model, context_tokens_band, total_samples, buckets } = raw;
  if (
    typeof model !== "string" ||
    !isContextTokensBand(context_tokens_band) ||
    !isNonNegativeInteger(total_samples) ||
    !Array.isArray(buckets)
  ) {
    throw new Error(`Invalid context series metadata at index ${index}`);
  }

  return {
    model,
    context_tokens_band,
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
    total_samples,
    evicted_samples,
    evicted_context_samples,
    gap_hit_rate,
    series,
    context_series,
  } = raw;

  if (
    typeof generated_at !== "string" ||
    !isNonNegativeInteger(window_minutes) ||
    !isNonNegativeInteger(resolution_minutes) ||
    !isRecord(filters) ||
    !isCoarseRegion(caller_region) ||
    !Array.isArray(available_models) ||
    !Array.isArray(available_regions) ||
    !isNonNegativeInteger(total_samples) ||
    !isNonNegativeInteger(evicted_samples) ||
    !isNonNegativeInteger(evicted_context_samples) ||
    !isNullableNumber(gap_hit_rate) ||
    !Array.isArray(series) ||
    !Array.isArray(context_series)
  ) {
    throw new Error("Invalid weather payload: missing required fields");
  }

  const filterModel = filters.model;
  const filterRegion = filters.region;
  const filterGapSeconds = filters.gap_seconds;
  const filterGapBucketSeconds = filters.gap_bucket_seconds;
  if (
    (filterModel !== null && typeof filterModel !== "string") ||
    (filterRegion !== null && !isCoarseRegion(filterRegion)) ||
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

  return {
    generated_at,
    window_minutes,
    resolution_minutes,
    filters: {
      model: filterModel,
      region: filterRegion,
      gap_seconds: filterGapSeconds,
      gap_bucket_seconds: filterGapBucketSeconds,
    },
    caller_region,
    available_models,
    available_regions,
    total_samples,
    evicted_samples,
    evicted_context_samples,
    gap_hit_rate,
    series: series.map((item, idx) => parseSeries(item, idx)),
    context_series: context_series.map((item, idx) =>
      parseContextSeries(item, idx),
    ),
  };
}
