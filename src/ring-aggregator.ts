import { gapMinuteFromSeconds } from "./normalize.ts";
import type {
  CoarseRegion,
  NormalizedObservation,
  ObservationResponse,
  WeatherBucket,
  WeatherQuery,
  WeatherSeries,
  WeatherSnapshot,
} from "./types.ts";

export const RING_SLOT_COUNT = 60;
export const MAX_ACTIVE_MODELS = 64;
export const MAX_ACTIVE_ROUTES = 32;
export const MAX_KEYS_PER_SLOT = 1024;
export const MIN_PUBLIC_SERIES_SAMPLES = 1;

export interface RingSlot {
  minuteEpoch: number;
  counts: Record<string, [number, number]>;
  /** Observations of this minute removed by the cardinality limits. */
  evictedSamples: number;
}

export interface InternalRingPayload {
  generated_at_ms: number;
  slots: Array<RingSlot | null>;
}

export interface RecordRingObservationOptions {
  maxActiveModels?: number;
  maxActiveRoutes?: number;
  maxKeysPerSlot?: number;
  onSlotMutated?: (slotIndex: number) => void;
}

export interface BuildWeatherSnapshotOptions {
  minSeriesSamples?: number;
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

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export function parsePositiveIntSetting(
  raw: string | undefined,
  name: string,
  defaultValue: number,
): number {
  if (raw === undefined) {
    return defaultValue;
  }
  const parsed = /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} must be a positive integer, got: ${raw}`);
  }
  return parsed;
}

export function parseMinSeriesSamples(raw: string | undefined): number {
  return parsePositiveIntSetting(
    raw,
    "EMBERCLINE_MIN_SERIES_SAMPLES",
    MIN_PUBLIC_SERIES_SAMPLES,
  );
}

function isValidSlotCounts(
  value: unknown,
): value is Record<string, [number, number]> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  for (const [key, pair] of Object.entries(value as Record<string, unknown>)) {
    const parts = key.split("|");
    if (parts.length !== 4) {
      return false;
    }
    const gapMinute = Number(parts[3]);
    if (
      !Number.isInteger(gapMinute) ||
      gapMinute < 0 ||
      gapMinute >= RING_SLOT_COUNT
    ) {
      return false;
    }
    if (!Array.isArray(pair) || pair.length !== 2) {
      return false;
    }
    const hits = pair[0];
    const total = pair[1];
    if (
      typeof hits !== "number" ||
      typeof total !== "number" ||
      !Number.isInteger(hits) ||
      !Number.isInteger(total) ||
      hits < 0 ||
      total < 0 ||
      hits > total
    ) {
      return false;
    }
  }
  return true;
}

export function isValidRingSlot(value: unknown): value is RingSlot {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.minuteEpoch === "number" &&
    Number.isInteger(obj.minuteEpoch) &&
    isValidSlotCounts(obj.counts) &&
    typeof obj.evictedSamples === "number" &&
    Number.isSafeInteger(obj.evictedSamples) &&
    obj.evictedSamples >= 0
  );
}

export function isValidInternalRingPayload(
  value: unknown,
): value is InternalRingPayload {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.generated_at_ms !== "number" ||
    !Number.isFinite(obj.generated_at_ms) ||
    !Array.isArray(obj.slots) ||
    obj.slots.length > RING_SLOT_COUNT
  ) {
    return false;
  }
  for (const slot of obj.slots) {
    if (slot !== null && !isValidRingSlot(slot)) {
      return false;
    }
  }
  return true;
}

export function createEmptyRingSlots(): Array<RingSlot | null> {
  return Array.from({ length: RING_SLOT_COUNT }, () => null);
}

export function makeCounterKey(obs: NormalizedObservation): string {
  return `${obs.model}|${obs.region}|${obs.route}|${obs.gap_minute}`;
}

function gapBucketSeconds(
  bucketIndex: number,
  resolutionMinutes: number,
): [number, number] {
  const startMinute = bucketIndex * resolutionMinutes;
  const endMinute = Math.min(RING_SLOT_COUNT, startMinute + resolutionMinutes);
  return [startMinute * 60, endMinute * 60];
}

export function buildObservationResponse(
  observations: NormalizedObservation[],
  recorded: boolean,
): ObservationResponse {
  const lastObs = observations[
    observations.length - 1
  ] as NormalizedObservation;
  return {
    accepted: true,
    recorded,
    accepted_count: observations.length,
    normalized_model: lastObs.model,
    normalized_models: Array.from(new Set(observations.map((o) => o.model))),
    region: lastObs.region,
    interpreted: observations.map((obs) => ({
      model: obs.model,
      route: obs.route,
      region: obs.region,
      gap_seconds: obs.gap_seconds,
      gap_bucket_seconds: gapBucketSeconds(obs.gap_minute, 1),
      cache_hit: obs.cache_hit,
      read_ratio_band: obs.read_ratio_band,
    })),
  };
}

interface LfuEntry {
  total: number;
  lastMinute: number;
}

function recordLfuStat(
  map: Map<string, LfuEntry>,
  name: string,
  total: number,
  minuteEpoch: number,
): void {
  const prev = map.get(name);
  if (prev) {
    prev.total += total;
    if (minuteEpoch > prev.lastMinute) {
      prev.lastMinute = minuteEpoch;
    }
  } else {
    map.set(name, { total, lastMinute: minuteEpoch });
  }
}

function findLfuVictim(stats: ReadonlyMap<string, LfuEntry>): string | null {
  let victim: string | null = null;
  let victimStat: LfuEntry | null = null;
  for (const [name, stat] of stats) {
    if (
      victim === null ||
      victimStat === null ||
      stat.total < victimStat.total ||
      (stat.total === victimStat.total &&
        stat.lastMinute < victimStat.lastMinute) ||
      (stat.total === victimStat.total &&
        stat.lastMinute === victimStat.lastMinute &&
        name.localeCompare(victim) < 0)
    ) {
      victim = name;
      victimStat = stat;
    }
  }
  return victim;
}

/** Removes a counter from its slot and adds its observations to that slot's evicted count. */
function evictEntry(slot: RingSlot, key: string): void {
  slot.evictedSamples += slot.counts[key]?.[1] ?? 0;
  delete slot.counts[key];
}

/**
 * Counts an observation in the minute it occurred (`age_seconds` before it was received).
 * A minute older than the ring goes to the oldest one, so it never reuses the slot of the
 * minute of receipt.
 */
export function recordRingObservation(
  slots: Array<RingSlot | null>,
  obs: NormalizedObservation,
  receivedEpochSeconds: number,
  options?: RecordRingObservationOptions,
): number {
  const maxActiveModels = validatePositiveInt(
    options?.maxActiveModels ?? MAX_ACTIVE_MODELS,
    "maxActiveModels",
  );
  const maxActiveRoutes = validatePositiveInt(
    options?.maxActiveRoutes ?? MAX_ACTIVE_ROUTES,
    "maxActiveRoutes",
  );
  const maxKeysPerSlot = validatePositiveInt(
    options?.maxKeysPerSlot ?? MAX_KEYS_PER_SLOT,
    "maxKeysPerSlot",
  );

  const currentMinute = Math.floor(receivedEpochSeconds / 60);
  const minRingMinute = currentMinute - (RING_SLOT_COUNT - 1);
  const targetMinute = Math.max(
    minRingMinute,
    Math.floor((receivedEpochSeconds - obs.age_seconds) / 60),
  );
  const slotIndex =
    ((targetMinute % RING_SLOT_COUNT) + RING_SLOT_COUNT) % RING_SLOT_COUNT;
  const existingSlot = slots[slotIndex] ?? null;
  const isTargetSlotActive =
    existingSlot !== null && existingSlot.minuteEpoch === targetMinute;
  const key = makeCounterKey(obs);

  if (isTargetSlotActive) {
    const existing = existingSlot.counts[key];
    if (existing) {
      existing[0] += obs.cache_hit ? 1 : 0;
      existing[1] += 1;
      options?.onSlotMutated?.(slotIndex);
      return slotIndex;
    }
  }

  const activeModels = new Map<string, LfuEntry>();
  const activeRoutes = new Map<string, LfuEntry>();
  const targetSlotKeyStats = new Map<string, LfuEntry>();

  for (const slot of slots) {
    if (
      !slot ||
      slot.minuteEpoch < minRingMinute ||
      slot.minuteEpoch > currentMinute
    ) {
      continue;
    }
    for (const [entryKey, pair] of Object.entries(slot.counts)) {
      const total = pair[1];
      if (total <= 0) {
        continue;
      }
      const parts = entryKey.split("|");
      if (parts.length !== 4) {
        continue;
      }
      const model = parts[0] as string;
      const route = parts[2] as string;
      recordLfuStat(activeModels, model, total, slot.minuteEpoch);
      recordLfuStat(activeRoutes, route, total, slot.minuteEpoch);
      if (isTargetSlotActive && entryKey in existingSlot.counts) {
        recordLfuStat(targetSlotKeyStats, entryKey, total, slot.minuteEpoch);
      }
    }
  }

  let victimModel: string | null = null;
  if (!activeModels.has(obs.model) && activeModels.size >= maxActiveModels) {
    victimModel = findLfuVictim(activeModels);
  }

  if (victimModel !== null) {
    activeRoutes.clear();
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (
        !slot ||
        slot.minuteEpoch < minRingMinute ||
        slot.minuteEpoch > currentMinute
      ) {
        continue;
      }
      let mutated = false;
      for (const [entryKey, pair] of Object.entries(slot.counts)) {
        const parts = entryKey.split("|");
        if (parts.length !== 4) {
          continue;
        }
        if (parts[0] === victimModel) {
          evictEntry(slot, entryKey);
          targetSlotKeyStats.delete(entryKey);
          mutated = true;
          continue;
        }
        const total = pair[1];
        if (total > 0) {
          recordLfuStat(
            activeRoutes,
            parts[2] as string,
            total,
            slot.minuteEpoch,
          );
        }
      }
      if (mutated) {
        options?.onSlotMutated?.(i);
      }
    }
  }

  let victimRoute: string | null = null;
  if (!activeRoutes.has(obs.route) && activeRoutes.size >= maxActiveRoutes) {
    victimRoute = findLfuVictim(activeRoutes);
  }

  if (victimRoute !== null) {
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (
        !slot ||
        slot.minuteEpoch < minRingMinute ||
        slot.minuteEpoch > currentMinute
      ) {
        continue;
      }
      let mutated = false;
      for (const entryKey of Object.keys(slot.counts)) {
        const parts = entryKey.split("|");
        if (parts.length === 4 && parts[2] === victimRoute) {
          evictEntry(slot, entryKey);
          targetSlotKeyStats.delete(entryKey);
          mutated = true;
        }
      }
      if (mutated) {
        options?.onSlotMutated?.(i);
      }
    }
  }

  if (isTargetSlotActive) {
    let survivingKeys = Object.keys(existingSlot.counts).length;
    while (survivingKeys >= maxKeysPerSlot) {
      const victimKey = findLfuVictim(targetSlotKeyStats);
      if (victimKey === null) {
        break;
      }
      evictEntry(existingSlot, victimKey);
      targetSlotKeyStats.delete(victimKey);
      survivingKeys -= 1;
      options?.onSlotMutated?.(slotIndex);
    }
  }

  let targetSlot = slots[slotIndex];
  if (!targetSlot || targetSlot.minuteEpoch !== targetMinute) {
    targetSlot = { minuteEpoch: targetMinute, counts: {}, evictedSamples: 0 };
    slots[slotIndex] = targetSlot;
  }
  targetSlot.counts[key] = [obs.cache_hit ? 1 : 0, 1];
  options?.onSlotMutated?.(slotIndex);

  return slotIndex;
}

export function buildWeatherSnapshot(
  slots: ReadonlyArray<RingSlot | null>,
  query: WeatherQuery,
  callerRegion: CoarseRegion,
  nowMs: number,
  options?: BuildWeatherSnapshotOptions,
): WeatherSnapshot {
  const minSeriesSamples = validatePositiveInt(
    options?.minSeriesSamples ?? MIN_PUBLIC_SERIES_SAMPLES,
    "minSeriesSamples",
  );
  const currentMinute = Math.floor(nowMs / 60_000);
  const minRingMinute = currentMinute - (RING_SLOT_COUNT - 1);
  const windowStartMinute = currentMinute - (query.window_minutes - 1);
  const effectiveMinMinute = Math.max(minRingMinute, windowStartMinute);
  const recentStartMinute =
    currentMinute - Math.floor(query.window_minutes / 2) + 1;
  const resolution = query.resolution_minutes;
  const targetBucketIndex =
    query.gap_seconds === undefined
      ? null
      : Math.floor(gapMinuteFromSeconds(query.gap_seconds) / resolution);

  const pairTotals = new Map<string, number>();
  const unfilteredTriples = new Map<
    string,
    { model: string; region: CoarseRegion; route: string }
  >();

  const seriesMap = new Map<
    string,
    {
      model: string;
      region: CoarseRegion;
      route: string;
      hits: number;
      totalSamples: number;
      earlierHits: number;
      earlierTotal: number;
      recentHits: number;
      recentTotal: number;
      buckets: Map<number, BucketAccumulator>;
    }
  >();
  let evictedSamples = 0;

  for (const slot of slots) {
    if (
      !slot ||
      slot.minuteEpoch < effectiveMinMinute ||
      slot.minuteEpoch > currentMinute
    ) {
      continue;
    }
    evictedSamples += slot.evictedSamples;
    const isRecentHalf = slot.minuteEpoch >= recentStartMinute;

    for (const [key, pair] of Object.entries(slot.counts)) {
      const parts = key.split("|");
      if (parts.length !== 4) {
        continue;
      }
      const model = parts[0] as string;
      const region = parts[1] as CoarseRegion;
      const route = parts[2] as string;
      const gapMinute = Number(parts[3]);

      const hits = pair[0];
      const total = pair[1];
      if (total <= 0) {
        continue;
      }

      const pairKey = `${model}|${route}`;
      pairTotals.set(pairKey, (pairTotals.get(pairKey) ?? 0) + total);

      const seriesKey = `${model}|${region}|${route}`;
      if (!unfilteredTriples.has(seriesKey)) {
        unfilteredTriples.set(seriesKey, { model, region, route });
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
      const bucketIndex = Math.floor(gapMinute / resolution);
      if (targetBucketIndex !== null && bucketIndex !== targetBucketIndex) {
        continue;
      }

      let entry = seriesMap.get(seriesKey);
      if (!entry) {
        entry = {
          model,
          region,
          route,
          hits: 0,
          totalSamples: 0,
          earlierHits: 0,
          earlierTotal: 0,
          recentHits: 0,
          recentTotal: 0,
          buckets: new Map(),
        };
        seriesMap.set(seriesKey, entry);
      }
      entry.hits += hits;
      entry.totalSamples += total;
      if (isRecentHalf) {
        entry.recentHits += hits;
        entry.recentTotal += total;
      } else {
        entry.earlierHits += hits;
        entry.earlierTotal += total;
      }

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

  const isEstablished = (model: string, route: string): boolean =>
    (pairTotals.get(`${model}|${route}`) ?? 0) >= minSeriesSamples;

  const availableModels = new Set<string>();
  const availableRegions = new Set<CoarseRegion>();
  const availableRoutes = new Set<string>();

  for (const triple of unfilteredTriples.values()) {
    if (!isEstablished(triple.model, triple.route)) {
      continue;
    }
    availableModels.add(triple.model);
    availableRegions.add(triple.region);
    availableRoutes.add(triple.route);
  }

  const sortedEntries = Array.from(seriesMap.values())
    .filter((entry) => isEstablished(entry.model, entry.route))
    .sort((a, b) => {
      if (a.model !== b.model) return a.model.localeCompare(b.model);
      if (a.region !== b.region) return a.region.localeCompare(b.region);
      return a.route.localeCompare(b.route);
    });

  let totalSamples = 0;
  let overallHits = 0;
  let overallEarlierHits = 0;
  let overallEarlierTotal = 0;
  let overallRecentHits = 0;
  let overallRecentTotal = 0;

  const series: WeatherSeries[] = sortedEntries.map((entry) => {
    totalSamples += entry.totalSamples;
    overallHits += entry.hits;
    overallEarlierHits += entry.earlierHits;
    overallEarlierTotal += entry.earlierTotal;
    overallRecentHits += entry.recentHits;
    overallRecentTotal += entry.recentTotal;

    const bucketIndices = Array.from(entry.buckets.keys()).sort(
      (a, b) => a - b,
    );
    const buckets: WeatherBucket[] = bucketIndices.map((idx) => {
      const acc = entry.buckets.get(idx) as BucketAccumulator;
      const [gapMinSeconds, gapMaxSeconds] = gapBucketSeconds(idx, resolution);
      const trendDelta =
        acc.earlierTotal > 0 && acc.recentTotal > 0
          ? round4(
              acc.recentHits / acc.recentTotal -
                acc.earlierHits / acc.earlierTotal,
            )
          : null;
      return {
        gap_min_seconds: gapMinSeconds,
        gap_max_seconds: gapMaxSeconds,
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
      gap_seconds: query.gap_seconds ?? null,
      gap_bucket_seconds:
        targetBucketIndex === null
          ? null
          : gapBucketSeconds(targetBucketIndex, resolution),
    },
    caller_region: callerRegion,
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
    evicted_samples: evictedSamples,
    overall_hit_rate: overallHitRate,
    overall_trend_delta: overallTrendDelta,
    series,
  };
}
