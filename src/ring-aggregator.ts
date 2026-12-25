import { gapMinuteFromSeconds } from "./normalize.ts";
import {
  CONTEXT_TOKENS_BANDS,
  type CoarseRegion,
  type ContextTokensBand,
  type NormalizedObservation,
  type ObservationResponse,
  type WeatherBucket,
  type WeatherContextSeries,
  type WeatherQuery,
  type WeatherSeries,
  type WeatherSnapshot,
} from "./types.ts";

export const RING_SLOT_COUNT = 60;
export const MAX_ACTIVE_MODELS = 64;
/** Limit on the items of the whole ring. An item is one key of either kind counted in one minute. */
export const MAX_ACTIVE_KEYS = 4096;
export const MIN_PUBLIC_SERIES_SAMPLES = 1;

type RingCounts = Record<string, [hits: number, total: number]>;

export interface RingSlot {
  minuteEpoch: number;
  /** Every observation, by `model|region|gap_minute`. */
  counts: RingCounts;
  /** Observations with a band once more, by `model|context_tokens_band|gap_minute`. */
  contextCounts: RingCounts;
  /** Observations of this minute removed from `counts` by the cardinality limits. */
  evictedSamples: number;
  /** Observations of this minute removed from `contextCounts` by the cardinality limits. */
  evictedContextSamples: number;
}

export interface InternalRingPayload {
  generated_at_ms: number;
  slots: Array<RingSlot | null>;
}

export interface RecordRingObservationsOptions {
  maxActiveModels?: number;
  maxActiveKeys?: number;
}

export interface BuildWeatherSnapshotOptions {
  minSeriesSamples?: number;
}

interface BucketAccumulator {
  hits: number;
  total: number;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Checks one `model|region|gap_minute` or `model|context_tokens_band|gap_minute` key and its `[hits, total]`. */
function isValidCount(key: string, pair: unknown): pair is [number, number] {
  const parts = key.split("|");
  if (parts.length !== 3) {
    return false;
  }
  const gapMinute = Number(parts[2]);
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
  return (
    typeof hits === "number" &&
    typeof total === "number" &&
    Number.isInteger(hits) &&
    Number.isInteger(total) &&
    hits >= 0 &&
    hits <= total
  );
}

function isValidSlotCounts(value: unknown): value is RingCounts {
  return (
    isPlainObject(value) &&
    Object.entries(value).every(([key, pair]) => isValidCount(key, pair))
  );
}

function isEvictedCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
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
    isValidSlotCounts(obj.contextCounts) &&
    isEvictedCount(obj.evictedSamples) &&
    isEvictedCount(obj.evictedContextSamples)
  );
}

function withoutInvalidCounts(counts: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(counts).filter(([key, pair]) => isValidCount(key, pair)),
  );
}

/** Reads one saved slot without its invalid counts, or null if the slot itself is invalid. */
export function restoreRingSlot(value: unknown): RingSlot | null {
  if (
    !isPlainObject(value) ||
    !isPlainObject(value.counts) ||
    !isPlainObject(value.contextCounts)
  ) {
    return null;
  }
  const slot = {
    ...value,
    counts: withoutInvalidCounts(value.counts),
    contextCounts: withoutInvalidCounts(value.contextCounts),
  };
  return isValidRingSlot(slot) ? slot : null;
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
      region: obs.region,
      gap_seconds: obs.gap_seconds,
      gap_bucket_seconds: gapBucketSeconds(obs.gap_minute, 1),
      cache_hit: obs.cache_hit,
      context_tokens_band: obs.context_tokens_band,
    })),
  };
}

interface LfuEntry {
  name: string;
  total: number;
  lastMinute: number;
}

/** Eviction order: fewest observations, then the oldest last observation, then name. */
function isEvictedBefore(a: LfuEntry, b: LfuEntry): boolean {
  if (a.total !== b.total) {
    return a.total < b.total;
  }
  if (a.lastMinute !== b.lastMinute) {
    return a.lastMinute < b.lastMinute;
  }
  return a.name.localeCompare(b.name) < 0;
}

/** The two kinds of items, named after the counts of a slot that hold them. */
type CountsName = "counts" | "contextCounts";

interface RingItem {
  slot: RingSlot;
  countsName: CountsName;
  key: string;
  model: string;
  evicted: boolean;
}

function samplesOf({ slot, countsName, key }: RingItem): number {
  return (slot[countsName][key] as [number, number])[1];
}

interface HeapEntry extends LfuEntry {
  item: RingItem;
}

/** Binary heap whose first entry is the next one to evict. */
class EvictionHeap {
  private readonly entries: HeapEntry[] = [];

  push(entry: HeapEntry): void {
    const { entries } = this;
    let i = entries.length;
    while (i > 0) {
      const parentIndex = (i - 1) >> 1;
      const parent = entries[parentIndex] as HeapEntry;
      if (!isEvictedBefore(entry, parent)) {
        break;
      }
      entries[i] = parent;
      i = parentIndex;
    }
    entries[i] = entry;
  }

  pop(): HeapEntry | undefined {
    const { entries } = this;
    const first = entries[0];
    const last = entries.pop();
    if (last === undefined || entries.length === 0) {
      return first;
    }
    let i = 0;
    while (true) {
      let childIndex = 2 * i + 1;
      if (childIndex >= entries.length) {
        break;
      }
      const right = entries[childIndex + 1];
      if (
        right !== undefined &&
        isEvictedBefore(right, entries[childIndex] as HeapEntry)
      ) {
        childIndex += 1;
      }
      const child = entries[childIndex] as HeapEntry;
      if (!isEvictedBefore(child, last)) {
        break;
      }
      entries[i] = child;
      i = childIndex;
    }
    entries[i] = last;
    return first;
  }
}

/** The items of one model. Its samples are those of `counts`, which holds every observation. */
class ModelItems {
  readonly items = new Set<RingItem>();
  private total = 0;
  private readonly minuteTotals = new Map<number, number>();

  addSamples(minuteEpoch: number, samples: number): void {
    this.total += samples;
    const minuteTotal = (this.minuteTotals.get(minuteEpoch) ?? 0) + samples;
    if (minuteTotal === 0) {
      this.minuteTotals.delete(minuteEpoch);
    } else {
      this.minuteTotals.set(minuteEpoch, minuteTotal);
    }
  }

  lfuEntry(name: string): LfuEntry {
    return {
      name,
      total: this.total,
      lastMinute: Math.max(...this.minuteTotals.keys()),
    };
  }
}

/**
 * Totals of every item in the ring, kept up to date while one request is recorded, so
 * that the ring is scanned once per request and not once per observation.
 */
class RingIndex {
  private readonly models = new Map<string, ModelItems>();
  private itemCount = 0;
  private heap: EvictionHeap | null = null;

  constructor(slots: ReadonlyArray<RingSlot | null>) {
    for (const slot of slots) {
      if (!slot) {
        continue;
      }
      for (const countsName of ["counts", "contextCounts"] as const) {
        for (const key of Object.keys(slot[countsName])) {
          // slice() instead of split(): this runs for every item of a full ring.
          this.addItem(slot, countsName, key, key.slice(0, key.indexOf("|")));
        }
      }
    }
  }

  /** Follows an item added to the counts of a slot. */
  addItem(
    slot: RingSlot,
    countsName: CountsName,
    key: string,
    model: string,
  ): void {
    const item: RingItem = { slot, countsName, key, model, evicted: false };
    this.itemCount += 1;
    let modelItems = this.models.get(model);
    if (!modelItems) {
      modelItems = new ModelItems();
      this.models.set(model, modelItems);
    }
    modelItems.items.add(item);
    if (countsName === "counts") {
      modelItems.addSamples(slot.minuteEpoch, samplesOf(item));
    }
    if (this.heap) {
      this.pushToHeap(this.heap, item);
    }
  }

  /** Follows an observation added to an item of `counts` that is already in the ring. */
  addSample(model: string, minuteEpoch: number): void {
    this.models.get(model)?.addSamples(minuteEpoch, 1);
  }

  /** Evicts whole models until `model` fits. */
  makeRoomForModel(model: string, limit: number): void {
    const { models } = this;
    if (models.has(model)) {
      return;
    }
    while (models.size >= limit) {
      let victim: LfuEntry | null = null;
      for (const [name, modelItems] of models) {
        const entry = modelItems.lfuEntry(name);
        if (victim === null || isEvictedBefore(entry, victim)) {
          victim = entry;
        }
      }
      const victimItems = models.get((victim as LfuEntry).name) as ModelItems;
      for (const item of [...victimItems.items]) {
        this.evict(item);
      }
    }
  }

  /** Evicts single items until one more item fits. */
  makeRoomForItem(limit: number): void {
    if (this.itemCount < limit) {
      return;
    }
    if (this.heap === null) {
      this.heap = new EvictionHeap();
      for (const { items } of this.models.values()) {
        for (const item of items) {
          this.pushToHeap(this.heap, item);
        }
      }
    }
    while (this.itemCount >= limit) {
      const entry = this.heap.pop();
      if (entry === undefined) {
        throw new Error("The eviction heap does not hold every ring item");
      }
      const { item } = entry;
      if (item.evicted) {
        continue;
      }
      if (entry.total === samplesOf(item)) {
        this.evict(item);
      } else {
        // Observations were added after the entry was pushed.
        this.pushToHeap(this.heap, item);
      }
    }
  }

  private pushToHeap(heap: EvictionHeap, item: RingItem): void {
    heap.push({
      item,
      name: item.key,
      total: samplesOf(item),
      lastMinute: item.slot.minuteEpoch,
    });
  }

  /** Removes an item and adds its observations to the evicted count of its minute. */
  private evict(item: RingItem): void {
    const { slot, countsName, key } = item;
    const samples = samplesOf(item);
    delete slot[countsName][key];
    item.evicted = true;
    this.itemCount -= 1;
    const modelItems = this.models.get(item.model) as ModelItems;
    modelItems.items.delete(item);
    if (countsName === "counts") {
      slot.evictedSamples += samples;
      modelItems.addSamples(slot.minuteEpoch, -samples);
    } else {
      slot.evictedContextSamples += samples;
    }
    if (modelItems.items.size === 0) {
      this.models.delete(item.model);
    }
  }
}

export function ringSlotIndex(minuteEpoch: number): number {
  return ((minuteEpoch % RING_SLOT_COUNT) + RING_SLOT_COUNT) % RING_SLOT_COUNT;
}

/** Empties every slot outside the 60 minutes that end with `currentMinute`. */
export function dropInactiveSlots(
  slots: Array<RingSlot | null>,
  currentMinute: number,
): void {
  for (const [i, slot] of slots.entries()) {
    if (
      slot &&
      (slot.minuteEpoch <= currentMinute - RING_SLOT_COUNT ||
        slot.minuteEpoch > currentMinute)
    ) {
      slots[i] = null;
    }
  }
}

/**
 * Counts the observations of one request, each by region and, with a band, once more by
 * `context_tokens_band`, in the minute it occurred (`age_seconds`
 * before it was received). A minute older than the ring goes to the oldest one, so it never
 * reuses the slot of the minute of receipt.
 */
export function recordRingObservations(
  slots: Array<RingSlot | null>,
  observations: readonly NormalizedObservation[],
  receivedEpochSeconds: number,
  options?: RecordRingObservationsOptions,
): void {
  const maxActiveModels = validatePositiveInt(
    options?.maxActiveModels ?? MAX_ACTIVE_MODELS,
    "maxActiveModels",
  );
  const maxActiveKeys = validatePositiveInt(
    options?.maxActiveKeys ?? MAX_ACTIVE_KEYS,
    "maxActiveKeys",
  );

  const currentMinute = Math.floor(receivedEpochSeconds / 60);
  dropInactiveSlots(slots, currentMinute);

  let index: RingIndex | null = null;
  for (const obs of observations) {
    const minuteEpoch = Math.max(
      currentMinute - (RING_SLOT_COUNT - 1),
      Math.floor((receivedEpochSeconds - obs.age_seconds) / 60),
    );
    const slotIndex = ringSlotIndex(minuteEpoch);
    const slot = slots[slotIndex] ?? {
      minuteEpoch,
      counts: {},
      contextCounts: {},
      evictedSamples: 0,
      evictedContextSamples: 0,
    };
    slots[slotIndex] = slot;

    const hits = obs.cache_hit ? 1 : 0;
    for (const [countsName, group] of [
      ["counts", obs.region],
      ["contextCounts", obs.context_tokens_band],
    ] as const) {
      if (group === null) {
        continue;
      }
      const key = `${obs.model}|${group}|${obs.gap_minute}`;
      const existing = slot[countsName][key];
      if (existing) {
        existing[0] += hits;
        existing[1] += 1;
        if (countsName === "counts") {
          index?.addSample(obs.model, minuteEpoch);
        }
        continue;
      }

      index ??= new RingIndex(slots);
      index.makeRoomForModel(obs.model, maxActiveModels);
      index.makeRoomForItem(maxActiveKeys);
      slot[countsName][key] = [hits, 1];
      index.addItem(slot, countsName, key, obs.model);
    }
  }
}

interface SeriesEntry<Group> {
  model: string;
  group: Group;
  totalSamples: number;
  buckets: Map<number, BucketAccumulator>;
}

/** Sums the items of one kind into one entry for each model and group. */
class SeriesTable<Group extends string> {
  private readonly entries = new Map<string, SeriesEntry<Group>>();

  add(
    model: string,
    group: Group,
    bucketIndex: number,
    [hits, total]: readonly [number, number],
  ): void {
    const key = `${model}|${group}`;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { model, group, totalSamples: 0, buckets: new Map() };
      this.entries.set(key, entry);
    }
    entry.totalSamples += total;
    let acc = entry.buckets.get(bucketIndex);
    if (!acc) {
      acc = { hits: 0, total: 0 };
      entry.buckets.set(bucketIndex, acc);
    }
    acc.hits += hits;
    acc.total += total;
  }

  /** The entries of the models that pass `isShown`, by model name and then by group. */
  sorted(
    isShown: (model: string) => boolean,
    compareGroups: (a: Group, b: Group) => number,
  ): Array<SeriesEntry<Group>> {
    return Array.from(this.entries.values())
      .filter((entry) => isShown(entry.model))
      .sort(
        (a, b) =>
          a.model.localeCompare(b.model) || compareGroups(a.group, b.group),
      );
  }
}

function toWeatherBuckets(
  buckets: ReadonlyMap<number, BucketAccumulator>,
  resolutionMinutes: number,
): WeatherBucket[] {
  return Array.from(buckets)
    .sort(([a], [b]) => a - b)
    .map(([index, { hits, total }]) => {
      const [gapMinSeconds, gapMaxSeconds] = gapBucketSeconds(
        index,
        resolutionMinutes,
      );
      return {
        gap_min_seconds: gapMinSeconds,
        gap_max_seconds: gapMaxSeconds,
        hits,
        total,
        hit_rate: round4(hits / total),
      };
    });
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
  const resolution = query.resolution_minutes;
  const targetBucketIndex =
    query.gap_seconds === undefined
      ? null
      : Math.floor(gapMinuteFromSeconds(query.gap_seconds) / resolution);

  const modelTotals = new Map<string, number>();
  const unfilteredPairs = new Map<
    string,
    { model: string; region: CoarseRegion }
  >();

  const regionTable = new SeriesTable<CoarseRegion>();
  const contextTable = new SeriesTable<ContextTokensBand>();
  let evictedSamples = 0;
  let evictedContextSamples = 0;

  /** Bucket of an item that the filters on both kinds of series select, or null. */
  const selectBucket = (model: string, gapMinute: number): number | null => {
    if (query.model !== undefined && model !== query.model) {
      return null;
    }
    const bucketIndex = Math.floor(gapMinute / resolution);
    return targetBucketIndex === null || bucketIndex === targetBucketIndex
      ? bucketIndex
      : null;
  };

  for (const slot of slots) {
    if (
      !slot ||
      slot.minuteEpoch < effectiveMinMinute ||
      slot.minuteEpoch > currentMinute
    ) {
      continue;
    }
    evictedSamples += slot.evictedSamples;
    evictedContextSamples += slot.evictedContextSamples;

    for (const [key, pair] of Object.entries(slot.counts)) {
      if (pair[1] <= 0) {
        continue;
      }
      const [model, region, gapMinute] = key.split("|") as [
        string,
        CoarseRegion,
        string,
      ];
      modelTotals.set(model, (modelTotals.get(model) ?? 0) + pair[1]);
      const pairKey = `${model}|${region}`;
      if (!unfilteredPairs.has(pairKey)) {
        unfilteredPairs.set(pairKey, { model, region });
      }
      if (query.region !== undefined && region !== query.region) {
        continue;
      }
      const bucketIndex = selectBucket(model, Number(gapMinute));
      if (bucketIndex !== null) {
        regionTable.add(model, region, bucketIndex, pair);
      }
    }

    for (const [key, pair] of Object.entries(slot.contextCounts)) {
      if (pair[1] <= 0) {
        continue;
      }
      const [model, band, gapMinute] = key.split("|") as [
        string,
        ContextTokensBand,
        string,
      ];
      const bucketIndex = selectBucket(model, Number(gapMinute));
      if (bucketIndex !== null) {
        contextTable.add(model, band, bucketIndex, pair);
      }
    }
  }

  const isEstablished = (model: string): boolean =>
    (modelTotals.get(model) ?? 0) >= minSeriesSamples;

  const availableModels = new Set<string>();
  const availableRegions = new Set<CoarseRegion>();

  for (const { model, region } of unfilteredPairs.values()) {
    if (!isEstablished(model)) {
      continue;
    }
    availableModels.add(model);
    availableRegions.add(region);
  }

  const sortedEntries = regionTable.sorted(isEstablished, (a, b) =>
    a.localeCompare(b),
  );

  let totalSamples = 0;

  const series: WeatherSeries[] = sortedEntries.map((entry) => {
    totalSamples += entry.totalSamples;
    return {
      model: entry.model,
      region: entry.group,
      total_samples: entry.totalSamples,
      buckets: toWeatherBuckets(entry.buckets, resolution),
    };
  });
  const contextSeries: WeatherContextSeries[] = contextTable
    .sorted(
      isEstablished,
      (a, b) =>
        CONTEXT_TOKENS_BANDS.indexOf(a) - CONTEXT_TOKENS_BANDS.indexOf(b),
    )
    .map((entry) => ({
      model: entry.model,
      context_tokens_band: entry.group,
      total_samples: entry.totalSamples,
      buckets: toWeatherBuckets(entry.buckets, resolution),
    }));

  let gapHitRate: number | null = null;
  if (targetBucketIndex !== null && totalSamples > 0) {
    const selected: BucketAccumulator = {
      hits: 0,
      total: 0,
    };
    for (const entry of sortedEntries) {
      const acc = entry.buckets.get(targetBucketIndex) as BucketAccumulator;
      selected.hits += acc.hits;
      selected.total += acc.total;
    }
    gapHitRate = round4(selected.hits / selected.total);
  }

  return {
    generated_at: new Date(nowMs).toISOString(),
    window_minutes: query.window_minutes,
    resolution_minutes: query.resolution_minutes,
    filters: {
      model: query.model ?? null,
      region: query.region ?? null,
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
    total_samples: totalSamples,
    evicted_samples: evictedSamples,
    evicted_context_samples: evictedContextSamples,
    gap_hit_rate: gapHitRate,
    series,
    context_series: contextSeries,
  };
}
