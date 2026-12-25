import {
  ALLOWED_RESOLUTIONS,
  COARSE_REGIONS,
  CONTEXT_TOKENS_BANDS,
  type CoarseRegion,
  type ContextTokensBand,
  DEFAULT_RESOLUTION,
  type ResolutionMinutes,
  type WeatherBucket,
  type WeatherSnapshot,
} from "./types.ts";

/** The vertical axes, in the order in which a model stacks its heatmaps. */
export const HEATMAP_AXES = ["region", "context"] as const;
export type HeatmapAxis = (typeof HEATMAP_AXES)[number];

const CONTEXT_BAND_LABELS: Readonly<Record<ContextTokensBand, string>> = {
  "0_32k": "< 32k",
  "32k_128k": "32k–128k",
  "128k_256k": "128k–256k",
  "256k_plus": "256k+",
};

export interface HeatmapCell {
  readonly index: number;
  readonly gapStartMin: number;
  readonly gapEndMin: number;
  readonly hits: number;
  readonly total: number;
  readonly hitRate: number | null;
}

export interface HeatmapRow {
  readonly label: string;
  readonly totalSamples: number;
  readonly cells: readonly HeatmapCell[];
}

export interface ModelHeatmap {
  /** `null` is the single unobserved entry of a snapshot without any series. */
  readonly model: string | null;
  readonly slotCount: number;
  readonly resolutionMinutes: number;
  readonly rows: Readonly<Record<HeatmapAxis, readonly HeatmapRow[]>>;
}

export interface HeatmapSummary {
  readonly slotCount: number;
  readonly resolutionMinutes: number;
  readonly models: readonly ModelHeatmap[];
}

export type ResolutionParseResult =
  { ok: true; value: ResolutionMinutes } | { ok: false; raw: string };

interface ModelAccumulator {
  readonly region: Readonly<Record<CoarseRegion, SlotAccumulator[]>>;
  readonly context: Readonly<Record<ContextTokensBand, SlotAccumulator[]>>;
}

interface SlotAccumulator {
  hits: number;
  total: number;
}

export function resolveInitialResolution(
  search: string,
): ResolutionParseResult {
  const params = new URLSearchParams(search);
  const raw = params.get("res");
  if (raw === null) {
    return { ok: true, value: DEFAULT_RESOLUTION };
  }
  const value = /^\d+$/.test(raw)
    ? ALLOWED_RESOLUTIONS.find((allowed) => allowed === Number(raw))
    : undefined;
  return value === undefined ? { ok: false, raw } : { ok: true, value };
}

function createEmptyAccumulators(slotCount: number): SlotAccumulator[] {
  const list: SlotAccumulator[] = [];
  for (let i = 0; i < slotCount; i++) {
    list.push({
      hits: 0,
      total: 0,
    });
  }
  return list;
}

function createEmptyModelAccumulator(slotCount: number): ModelAccumulator {
  return {
    region: {
      APAC: createEmptyAccumulators(slotCount),
      NAM: createEmptyAccumulators(slotCount),
      EUR: createEmptyAccumulators(slotCount),
      OTHER: createEmptyAccumulators(slotCount),
    },
    context: {
      "0_32k": createEmptyAccumulators(slotCount),
      "32k_128k": createEmptyAccumulators(slotCount),
      "128k_256k": createEmptyAccumulators(slotCount),
      "256k_plus": createEmptyAccumulators(slotCount),
    },
  };
}

function addBuckets(
  accumulators: readonly SlotAccumulator[],
  buckets: readonly WeatherBucket[],
  resolutionMinutes: number,
): void {
  for (const bucket of buckets) {
    if (bucket.total <= 0) {
      continue;
    }
    const gapStartMin = Math.floor(bucket.gap_min_seconds / 60);
    const rawIdx = Math.floor(gapStartMin / resolutionMinutes);
    const acc = accumulators[Math.min(accumulators.length - 1, rawIdx)];
    if (!acc) {
      continue;
    }
    acc.hits += bucket.hits;
    acc.total += bucket.total;
  }
}

function finalizeRow(
  label: string,
  accumulators: readonly SlotAccumulator[],
  resolutionMinutes: number,
): HeatmapRow {
  return {
    label,
    totalSamples: accumulators.reduce((sum, acc) => sum + acc.total, 0),
    cells: finalizeCells(accumulators, resolutionMinutes),
  };
}

function finalizeCells(
  accumulators: readonly SlotAccumulator[],
  resolutionMinutes: number,
): HeatmapCell[] {
  return accumulators.map((acc, index) => {
    const gapStartMin = index * resolutionMinutes;
    const gapEndMin = gapStartMin + resolutionMinutes;
    const hitRate = acc.total > 0 ? acc.hits / acc.total : null;
    return {
      index,
      gapStartMin,
      gapEndMin,
      hits: acc.hits,
      total: acc.total,
      hitRate,
    };
  });
}

/** Takes counts, not a rounded rate: 100% and 0% mean that every observation was a hit or a miss. */
export function formatHitRatePercent(hits: number, total: number): string {
  if (total === 0) {
    return "—";
  }
  if (hits === total) {
    return "100%";
  }
  if (hits === 0) {
    return "0%";
  }
  return `${Math.min(99, Math.max(1, Math.round((hits / total) * 100)))}%`;
}

export function aggregateModelHeatmaps(
  snapshot: WeatherSnapshot,
  targetResolution: ResolutionMinutes,
): HeatmapSummary {
  if (snapshot.resolution_minutes !== 1) {
    throw new Error(
      `Expected 1-minute snapshot resolution_minutes, got: ${String(snapshot.resolution_minutes)}`,
    );
  }
  if (!ALLOWED_RESOLUTIONS.includes(targetResolution)) {
    throw new Error(`Invalid target resolution: ${String(targetResolution)}`);
  }
  const resolutionMinutes = targetResolution;
  const slotCount = Math.ceil(snapshot.window_minutes / resolutionMinutes);
  if (slotCount <= 0) {
    throw new Error(
      `Invalid snapshot window_minutes: ${String(snapshot.window_minutes)}`,
    );
  }

  const byModel = new Map<string, ModelAccumulator>();

  const accumulatorOf = (model: string): ModelAccumulator => {
    let entry = byModel.get(model);
    if (!entry) {
      entry = createEmptyModelAccumulator(slotCount);
      byModel.set(model, entry);
    }
    return entry;
  };

  for (const { model, region, buckets } of snapshot.series) {
    addBuckets(accumulatorOf(model).region[region], buckets, resolutionMinutes);
  }
  for (const {
    model,
    context_tokens_band,
    buckets,
  } of snapshot.context_series) {
    addBuckets(
      accumulatorOf(model).context[context_tokens_band],
      buckets,
      resolutionMinutes,
    );
  }

  const entries: [string | null, ModelAccumulator][] =
    byModel.size === 0
      ? [[null, createEmptyModelAccumulator(slotCount)]]
      : Array.from(byModel.entries()).sort(([a], [b]) => a.localeCompare(b));

  const models: ModelHeatmap[] = entries.map(([model, entry]) => ({
    model,
    slotCount,
    resolutionMinutes,
    rows: {
      region: COARSE_REGIONS.map((region) =>
        finalizeRow(region, entry.region[region], resolutionMinutes),
      ),
      context: CONTEXT_TOKENS_BANDS.map((band) =>
        finalizeRow(
          CONTEXT_BAND_LABELS[band],
          entry.context[band],
          resolutionMinutes,
        ),
      ),
    },
  }));

  return {
    slotCount,
    resolutionMinutes,
    models,
  };
}
