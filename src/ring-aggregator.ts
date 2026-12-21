import type {
  AllowedBaseModel,
  CoarseRegion,
  NormalizedObservation,
  WeatherBucket,
  WeatherQuery,
  WeatherSeries,
  WeatherSnapshot,
} from "./types.ts";

export const RING_SLOT_COUNT = 60;

export interface RingSlot {
  minuteEpoch: number;
  counts: Record<string, [number, number]>;
}

interface BucketAccumulator {
  hits: number;
  total: number;
  earlierHits: number;
  earlierTotal: number;
  recentHits: number;
  recentTotal: number;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function createEmptyRingSlots(): Array<RingSlot | null> {
  return Array.from({ length: RING_SLOT_COUNT }, () => null);
}

export function makeCounterKey(obs: NormalizedObservation): string {
  return `${obs.model}|${obs.region}|${obs.route}|${obs.gap_minute}`;
}

export function recordRingObservation(
  slots: Array<RingSlot | null>,
  obs: NormalizedObservation,
  currentMinute: number,
): number {
  const slotIndex =
    ((currentMinute % RING_SLOT_COUNT) + RING_SLOT_COUNT) % RING_SLOT_COUNT;
  let slot = slots[slotIndex];
  if (!slot || slot.minuteEpoch !== currentMinute) {
    slot = { minuteEpoch: currentMinute, counts: {} };
    slots[slotIndex] = slot;
  }

  const key = makeCounterKey(obs);
  const existing = slot.counts[key];
  if (existing) {
    existing[0] += obs.cache_hit ? 1 : 0;
    existing[1] += 1;
  } else {
    slot.counts[key] = [obs.cache_hit ? 1 : 0, 1];
  }

  return slotIndex;
}

export function buildWeatherSnapshot(
  slots: ReadonlyArray<RingSlot | null>,
  query: WeatherQuery,
  nowMs: number,
): WeatherSnapshot {
  const currentMinute = Math.floor(nowMs / 60_000);
  const minRingMinute = currentMinute - (RING_SLOT_COUNT - 1);
  const windowStartMinute = currentMinute - (query.window_minutes - 1);
  const effectiveMinMinute = Math.max(minRingMinute, windowStartMinute);
  const recentStartMinute =
    currentMinute - Math.floor(query.window_minutes / 2) + 1;
  const resolution = query.resolution_minutes;

  const seriesMap = new Map<
    string,
    {
      model: AllowedBaseModel;
      region: CoarseRegion;
      route: string;
      totalSamples: number;
      buckets: Map<number, BucketAccumulator>;
    }
  >();

  const availableModels = new Set<AllowedBaseModel>();
  const availableRegions = new Set<CoarseRegion>();
  const availableRoutes = new Set<string>();

  let totalSamples = 0;
  let overallHits = 0;
  let overallEarlierHits = 0;
  let overallEarlierTotal = 0;
  let overallRecentHits = 0;
  let overallRecentTotal = 0;

  for (const slot of slots) {
    if (
      !slot ||
      slot.minuteEpoch < effectiveMinMinute ||
      slot.minuteEpoch > currentMinute
    ) {
      continue;
    }
    const isRecentHalf = slot.minuteEpoch >= recentStartMinute;

    for (const [key, pair] of Object.entries(slot.counts)) {
      const parts = key.split("|");
      if (parts.length !== 4) {
        continue;
      }
      const model = parts[0] as AllowedBaseModel;
      const region = parts[1] as CoarseRegion;
      const route = parts[2] as string;
      const gapMinute = Number(parts[3]);

      const hits = pair[0];
      const total = pair[1];
      if (total > 0) {
        availableModels.add(model);
        availableRegions.add(region);
        availableRoutes.add(route);
      }

      if (query.model !== undefined && model !== query.model) {
        continue;
      }
      if (query.region !== undefined && region !== query.region) {
        continue;
      }
      if (query.route !== undefined && route !== query.route) {
        continue;
      }

      totalSamples += total;
      overallHits += hits;
      if (isRecentHalf) {
        overallRecentHits += hits;
        overallRecentTotal += total;
      } else {
        overallEarlierHits += hits;
        overallEarlierTotal += total;
      }

      const seriesKey = `${model}|${region}|${route}`;
      let entry = seriesMap.get(seriesKey);
      if (!entry) {
        entry = {
          model,
          region,
          route,
          totalSamples: 0,
          buckets: new Map(),
        };
        seriesMap.set(seriesKey, entry);
      }
      entry.totalSamples += total;

      const bucketIndex = Math.floor(gapMinute / resolution);
      let acc = entry.buckets.get(bucketIndex);
      if (!acc) {
        acc = {
          hits: 0,
          total: 0,
          earlierHits: 0,
          earlierTotal: 0,
          recentHits: 0,
          recentTotal: 0,
        };
        entry.buckets.set(bucketIndex, acc);
      }

      acc.hits += hits;
      acc.total += total;
      if (isRecentHalf) {
        acc.recentHits += hits;
        acc.recentTotal += total;
      } else {
        acc.earlierHits += hits;
        acc.earlierTotal += total;
      }
    }
  }

  const sortedEntries = Array.from(seriesMap.values()).sort((a, b) => {
    if (a.model !== b.model) return a.model.localeCompare(b.model);
    if (a.region !== b.region) return a.region.localeCompare(b.region);
    return a.route.localeCompare(b.route);
  });

  const series: WeatherSeries[] = sortedEntries.map((entry) => {
    const bucketIndices = Array.from(entry.buckets.keys()).sort(
      (a, b) => a - b,
    );
    const buckets: WeatherBucket[] = bucketIndices.map((idx) => {
      const acc = entry.buckets.get(idx) as BucketAccumulator;
      const gapStartMin = idx * resolution;
      const gapEndMin = Math.min(RING_SLOT_COUNT, gapStartMin + resolution);
      const trendDelta =
        acc.earlierTotal > 0 && acc.recentTotal > 0
          ? round4(
              acc.recentHits / acc.recentTotal -
                acc.earlierHits / acc.earlierTotal,
            )
          : null;
      return {
        gap_min_seconds: gapStartMin * 60,
        gap_max_seconds: gapEndMin * 60,
        hits: acc.hits,
        total: acc.total,
        earlier_hits: acc.earlierHits,
        earlier_total: acc.earlierTotal,
        recent_hits: acc.recentHits,
        recent_total: acc.recentTotal,
        hit_rate: round4(acc.hits / acc.total),
        trend_delta: trendDelta,
      };
    });
    return {
      model: entry.model,
      region: entry.region,
      route: entry.route,
      total_samples: entry.totalSamples,
      buckets,
    };
  });

  const overallHitRate =
    totalSamples > 0 ? round4(overallHits / totalSamples) : null;
  const overallTrendDelta =
    overallEarlierTotal > 0 && overallRecentTotal > 0
      ? round4(
          overallRecentHits / overallRecentTotal -
            overallEarlierHits / overallEarlierTotal,
        )
      : null;

  return {
    generated_at: new Date(nowMs).toISOString(),
    window_minutes: query.window_minutes,
    resolution_minutes: query.resolution_minutes,
    filters: {
      model: query.model ?? null,
      region: query.region ?? null,
      route: query.route ?? null,
    },
    available_models: Array.from(availableModels).sort((a, b) =>
      a.localeCompare(b),
    ),
    available_regions: Array.from(availableRegions).sort((a, b) =>
      a.localeCompare(b),
    ),
    available_routes: Array.from(availableRoutes).sort((a, b) =>
      a.localeCompare(b),
    ),
    total_samples: totalSamples,
    overall_hit_rate: overallHitRate,
    overall_trend_delta: overallTrendDelta,
    series,
  };
}
