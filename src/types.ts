export const ALLOWED_BASE_MODELS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen-tiered",
  "gemini-helium",
] as const;
export type AllowedBaseModel = (typeof ALLOWED_BASE_MODELS)[number];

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
  route: string;
  read_ratio_band: ReadRatioBand;
  gap_seconds: number;
  cache_hit: boolean;
}

export interface NormalizedObservation {
  model: AllowedBaseModel;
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
  model?: AllowedBaseModel;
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
  model: AllowedBaseModel;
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
    model: AllowedBaseModel | null;
    region: CoarseRegion | null;
    route: string | null;
  };
  available_models: AllowedBaseModel[];
  available_regions: CoarseRegion[];
  available_routes: string[];
  total_samples: number;
  overall_hit_rate: number | null;
  overall_trend_delta: number | null;
  series: WeatherSeries[];
}

export interface ObservationResponse {
  accepted: true;
  normalized_model: AllowedBaseModel;
  region: CoarseRegion;
  snapshot: WeatherSnapshot;
}

export interface CircuitBreakerOpenBody {
  error: "circuit_breaker_open";
  tripped: true;
  tripped_until: string;
  retry_after_seconds: number;
}

export interface ApiErrorBody {
  error: string;
  message: string;
}

export interface Env {
  ASSETS?: Fetcher;
  WEATHER_DO?: DurableObjectNamespace;
}
