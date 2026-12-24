import {
  ALLOWED_RESOLUTIONS,
  COARSE_REGIONS,
  type CoarseRegion,
  DEFAULT_RESOLUTION,
  type ResolutionMinutes,
  type WeatherSnapshot,
} from "./types.ts";

export interface HeatmapCell {
  readonly index: number;
  readonly gapStartMin: number;
  readonly gapEndMin: number;
  readonly hits: number;
  readonly total: number;
  readonly hitRate: number | null;
  readonly trendDelta: number | null;
}

export interface RegionHeatmap {
  readonly region: CoarseRegion;
  readonly totalSamples: number;
  readonly cells: readonly HeatmapCell[];
}

export interface ModelHeatmap {
  /** `null` is the single unobserved heatmap of a snapshot without any series. */
  readonly model: string | null;
  readonly totalSamples: number;
  readonly slotCount: number;
  readonly resolutionMinutes: number;
  readonly regions: readonly RegionHeatmap[];
}

export interface HeatmapSummary {
  readonly totalSamples: number;
  readonly slotCount: number;
  readonly resolutionMinutes: number;
  readonly models: readonly ModelHeatmap[];
}

export type ResolutionParseResult =
  { ok: true; value: ResolutionMinutes } | { ok: false; raw: string };

interface ModelAccumulator {
  totalSamples: number;
  readonly regionTotals: Record<CoarseRegion, number>;
  readonly regionAccumulators: Record<CoarseRegion, SlotAccumulator[]>;
}

interface SlotAccumulator {
  hits: number;
  total: number;
  earlierHits: number;
  earlierTotal: number;
  recentHits: number;
  recentTotal: number;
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
      earlierHits: 0,
      earlierTotal: 0,
      recentHits: 0,
      recentTotal: 0,
    });
  }
  return list;
}

function createEmptyModelAccumulator(slotCount: number): ModelAccumulator {
  return {
    totalSamples: 0,
    regionTotals: {
      APAC: 0,
      NAM: 0,
      EUR: 0,
      OTHER: 0,
    },
    regionAccumulators: {
      APAC: createEmptyAccumulators(slotCount),
      NAM: createEmptyAccumulators(slotCount),
      EUR: createEmptyAccumulators(slotCount),
      OTHER: createEmptyAccumulators(slotCount),
    },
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
    const trendDelta =
      acc.recentTotal > 0 && acc.earlierTotal > 0
        ? (acc.recentHits / acc.recentTotal -
            acc.earlierHits / acc.earlierTotal) *
          100
        : null;
    return {
      index,
      gapStartMin,
      gapEndMin,
      hits: acc.hits,
      total: acc.total,
      hitRate,
      trendDelta,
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

export function formatTrendDeltaPoints(deltaPt: number | null): string {
  if (deltaPt === null) {
    return "—";
  }
  const rounded = Math.round(deltaPt * 10) / 10;
  if (rounded === 0) {
    return "0.0pt";
  }
  const sign = rounded > 0 ? "+" : "";
  return `${sign}${rounded.toFixed(1)}pt`;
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

  for (const series of snapshot.series) {
    let entry = byModel.get(series.model);
    if (!entry) {
      entry = createEmptyModelAccumulator(slotCount);
      byModel.set(series.model, entry);
    }

    const regionAccs = entry.regionAccumulators[series.region];
    for (const bucket of series.buckets) {
      if (bucket.total <= 0) {
        continue;
      }
      const gapStartMin = Math.floor(bucket.gap_min_seconds / 60);
      const rawIdx = Math.floor(gapStartMin / resolutionMinutes);
      if (rawIdx < 0) {
        continue;
      }
      const idx = Math.min(slotCount - 1, rawIdx);
      const acc = regionAccs[idx];
      if (!acc) {
        continue;
      }

      acc.hits += bucket.hits;
      acc.total += bucket.total;
      acc.earlierHits += bucket.earlier_hits;
      acc.earlierTotal += bucket.earlier_total;
      acc.recentHits += bucket.recent_hits;
      acc.recentTotal += bucket.recent_total;
      entry.regionTotals[series.region] += bucket.total;
      entry.totalSamples += bucket.total;
    }
  }

  const entries: [string | null, ModelAccumulator][] =
    byModel.size === 0
      ? [[null, createEmptyModelAccumulator(slotCount)]]
      : Array.from(byModel.entries()).sort(([a], [b]) => a.localeCompare(b));

  const models: ModelHeatmap[] = entries.map(([model, entry]) => {
    const regions: RegionHeatmap[] = COARSE_REGIONS.map((region) => ({
      region,
      totalSamples: entry.regionTotals[region],
      cells: finalizeCells(entry.regionAccumulators[region], resolutionMinutes),
    }));

    return {
      model,
      totalSamples: entry.totalSamples,
      slotCount,
      resolutionMinutes,
      regions,
    };
  });

  return {
    totalSamples: snapshot.total_samples,
    slotCount,
    resolutionMinutes,
    models,
  };
}
