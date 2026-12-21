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
  cache_hit?: boolean;
  read_ratio_band?: ReadRatioBand;
  input_tokens?: number;
  cache_read_tokens?: number;
}

export interface NormalizedObservation {
  model: string;
  region: CoarseRegion;
  route: string;
  read_ratio_band: ReadRatioBand;
  gap_seconds: number;
  gap_minute: number;
  cache_hit: boolean;
}

export interface WeatherQuery {
  resolution_minutes: number;
  window_minutes: number;
  model?: string;
  region?: CoarseRegion;
  route?: string;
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
  };
  available_models: string[];
  available_regions: CoarseRegion[];
  available_routes: string[];
  total_samples: number;
  overall_hit_rate: number | null;
  overall_trend_delta: number | null;
  series: WeatherSeries[];
}

export interface ObservationResponse {
  accepted: true;
  accepted_count: number;
  normalized_model: string;
  normalized_models: string[];
  region: CoarseRegion;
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

export interface Env {
  ASSETS?: Fetcher;
  WEATHER_DO?: DurableObjectNamespace;
  EMBERCLINE_MIN_SERIES_SAMPLES?: string;
}
