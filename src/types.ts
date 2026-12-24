export const READ_RATIO_BANDS = [
  "0",
  "1_25",
  "25_50",
  "50_75",
  "75_100",
] as const;
export type ReadRatioBand = (typeof READ_RATIO_BANDS)[number];

export const COARSE_REGIONS = ["APAC", "NAM", "EUR", "OTHER"] as const;
export type CoarseRegion = (typeof COARSE_REGIONS)[number];

export interface ObservationInput {
  model: string;
  route?: string;
  gap_seconds: number;
  /** Seconds from the response to the request that reports it; omitted means 0. */
  age_seconds?: number;
  cache_hit?: boolean;
  read_ratio_band?: ReadRatioBand;
  /** All input tokens of the previous turn, including cache reads and cache writes. */
  previous_total_input_tokens?: number;
  /** All input tokens of this turn, including cache reads and cache writes. */
  total_input_tokens?: number;
  cache_read_tokens?: number;
}

export interface NormalizedObservation {
  model: string;
  region: CoarseRegion;
  route: string;
  read_ratio_band: ReadRatioBand;
  gap_seconds: number;
  gap_minute: number;
  age_seconds: number;
  cache_hit: boolean;
}

export interface WeatherQuery {
  resolution_minutes: number;
  window_minutes: number;
  model?: string;
  region?: CoarseRegion;
  route?: string;
  gap_seconds?: number;
}

export interface WeatherBucket {
  gap_min_seconds: number;
  gap_max_seconds: number;
  hits: number;
  total: number;
  earlier_hits: number;
  earlier_total: number;
  recent_hits: number;
  recent_total: number;
  hit_rate: number;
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
  /** Region of the connection that requested this snapshot. */
  caller_region: CoarseRegion;
  available_models: string[];
  available_regions: CoarseRegion[];
  available_routes: string[];
  total_samples: number;
  /** Observations of this window removed by the cardinality limits, regardless of filters. */
  evicted_samples: number;
  /** Hit rate of the elapsed-time bucket selected by `gap_seconds`; null without `gap_seconds` or without samples. */
  gap_hit_rate: number | null;
  /** Recent-half minus earlier-half hit rate of that bucket; null also when either half has no samples. */
  gap_trend_delta: number | null;
  series: WeatherSeries[];
}

export interface InterpretedObservation {
  model: string;
  route: string;
  region: CoarseRegion;
  gap_seconds: number;
  gap_bucket_seconds: [number, number];
  cache_hit: boolean;
  read_ratio_band: ReadRatioBand;
}

export interface ObservationResponse {
  accepted: true;
  recorded: boolean;
  accepted_count: number;
  normalized_model: string;
  normalized_models: string[];
  region: CoarseRegion;
  interpreted: InterpretedObservation[];
  snapshot?: WeatherSnapshot;
}

export interface CircuitBreakerOpenBody {
  error: "circuit_breaker_open";
  tripped: true;
  tripped_until: string;
  retry_after_seconds: number;
}

export interface RateLimitExceededBody {
  error: "rate_limit_exceeded";
  message: string;
  retry_after_seconds: number;
}

export interface ApiErrorBody {
  error: string;
  message: string;
}

/** One invalid field of one observation. Never carries submitted values or unknown field names. */
export interface ObservationError {
  /** 0-based position in `observations`; 0 for a single `observation`. */
  index: number;
  /** `unknown` stands for any unknown fields, `observation` for an item that is not an object. */
  field: keyof ObservationInput | "observation" | "unknown";
  reason: string;
}

/** Every 400 of POST /api/v1/observations; `errors` is empty unless observations were checked. */
export interface InvalidObservationsBody extends ApiErrorBody {
  errors: ObservationError[];
}

export interface Env {
  ASSETS?: Fetcher;
  WEATHER_DO?: DurableObjectNamespace;
  EMBERCLINE_MIN_SERIES_SAMPLES?: string;
  EMBERCLINE_DAILY_WRITE_CAP?: string;
  EMBERCLINE_MONTHLY_WRITE_CAP?: string;
}
