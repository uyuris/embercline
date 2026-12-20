import { buildCircuitBreakerResponse } from "./circuit-breaker.ts";
import type {
  AllowedBaseModel,
  CoarseRegion,
  NormalizedObservation,
  ObservationResponse,
  WeatherBucket,
  WeatherQuery,
  WeatherSeries,
  WeatherSnapshot,
} from "./types.ts";

export const DAILY_REQUEST_CAP = 500_000;
export const MONTHLY_REQUEST_CAP = 15_000_000;
export const RING_SLOT_COUNT = 60;

export interface WeatherDOOptions {
  dailyRequestCap?: number;
  monthlyRequestCap?: number;
  now?: () => number;
}

interface RingSlot {
  minuteEpoch: number;
  counts: Record<string, [number, number]>;
}

interface CircuitState {
  utcDay: string;
  dailyCount: number;
  utcMonth: string;
  monthlyCount: number;
  trippedUntilMs: number;
}

interface RingSlotRow {
  [key: string]: SqlStorageValue;
  slot: number;
  minute_epoch: number;
  payload: string;
}

interface CircuitStateRow {
  [key: string]: SqlStorageValue;
  utc_day: string;
  daily_count: number;
  utc_month: string;
  monthly_count: number;
  tripped_until_ms: number;
}

interface BucketAccumulator {
  hits: number;
  total: number;
  earlierHits: number;
  earlierTotal: number;
  recentHits: number;
  recentTotal: number;
}

interface ObservePayload {
  observation: NormalizedObservation;
  query: WeatherQuery;
}

interface WeatherPayload {
  query: WeatherQuery;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function getUtcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function getUtcMonth(utcDay: string): string {
  return utcDay.slice(0, 7);
}

function nextUtcDayStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function nextUtcMonthStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

function validatePositiveCap(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function makeCounterKey(obs: NormalizedObservation): string {
  return `${obs.model}|${obs.region}|${obs.route}|${obs.gap_minute}`;
}

export class EmberclineWeatherDO {
  private readonly state: DurableObjectState;
  private readonly dailyRequestCap: number;
  private readonly monthlyRequestCap: number;
  private readonly now: () => number;

  private initialized = false;
  private readonly slots: Array<RingSlot | null> = Array.from(
    { length: RING_SLOT_COUNT },
    () => null,
  );
  private readonly dirtySlots = new Set<number>();
  private lastFlushMinute = -1;
  private circuitDirty = false;
  private circuitState: CircuitState;

  constructor(
    state: DurableObjectState,
    _env?: unknown,
    options?: WeatherDOOptions,
  ) {
    this.state = state;
    this.dailyRequestCap = validatePositiveCap(
      options?.dailyRequestCap ?? DAILY_REQUEST_CAP,
      "dailyRequestCap",
    );
    this.monthlyRequestCap = validatePositiveCap(
      options?.monthlyRequestCap ?? MONTHLY_REQUEST_CAP,
      "monthlyRequestCap",
    );
    this.now = options?.now ?? Date.now;

    const nowMs = this.now();
    const utcDay = getUtcDay(nowMs);
    this.circuitState = {
      utcDay,
      dailyCount: 0,
      utcMonth: getUtcMonth(utcDay),
      monthlyCount: 0,
      trippedUntilMs: 0,
    };
  }

  private ensureInitialized(): void {
    if (this.initialized) {
      return;
    }
    const sql = this.state.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS ring_slots (
        slot INTEGER PRIMARY KEY,
        minute_epoch INTEGER NOT NULL,
        payload TEXT NOT NULL
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS circuit_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        utc_day TEXT NOT NULL,
        daily_count INTEGER NOT NULL,
        utc_month TEXT NOT NULL,
        monthly_count INTEGER NOT NULL,
        tripped_until_ms INTEGER NOT NULL
      )
    `);

    const slotRows = sql
      .exec<RingSlotRow>(
        "SELECT slot, minute_epoch, payload FROM ring_slots WHERE slot >= 0 AND slot < 60",
      )
      .toArray();
    for (const row of slotRows) {
      const slotIndex = Number(row.slot);
      if (slotIndex >= 0 && slotIndex < RING_SLOT_COUNT) {
        const parsed = JSON.parse(String(row.payload)) as Record<
          string,
          [number, number]
        >;
        this.slots[slotIndex] = {
          minuteEpoch: Number(row.minute_epoch),
          counts: parsed,
        };
      }
    }

    const circuitRows = sql
      .exec<CircuitStateRow>(
        "SELECT utc_day, daily_count, utc_month, monthly_count, tripped_until_ms FROM circuit_state WHERE id = 1",
      )
      .toArray();
    const saved = circuitRows[0];
    if (saved) {
      this.circuitState = {
        utcDay: String(saved.utc_day),
        dailyCount: Number(saved.daily_count),
        utcMonth: String(saved.utc_month),
        monthlyCount: Number(saved.monthly_count),
        trippedUntilMs: Number(saved.tripped_until_ms),
      };
    }

    this.initialized = true;
  }

  private persistCircuitState(): void {
    const sql = this.state.storage.sql;
    sql.exec(
      `INSERT OR REPLACE INTO circuit_state (id, utc_day, daily_count, utc_month, monthly_count, tripped_until_ms)
       VALUES (1, ?, ?, ?, ?, ?)`,
      this.circuitState.utcDay,
      this.circuitState.dailyCount,
      this.circuitState.utcMonth,
      this.circuitState.monthlyCount,
      this.circuitState.trippedUntilMs,
    );
    this.circuitDirty = false;
  }

  private maybeFlushCheckpoint(currentMinute: number): void {
    if (this.lastFlushMinute >= currentMinute) {
      return;
    }
    if (this.dirtySlots.size === 0 && !this.circuitDirty) {
      return;
    }

    const sql = this.state.storage.sql;
    for (const slotIndex of this.dirtySlots) {
      const slot = this.slots[slotIndex];
      if (!slot) {
        continue;
      }
      sql.exec(
        `INSERT OR REPLACE INTO ring_slots (slot, minute_epoch, payload)
         VALUES (?, ?, ?)`,
        slotIndex,
        slot.minuteEpoch,
        JSON.stringify(slot.counts),
      );
    }
    this.dirtySlots.clear();

    if (this.circuitDirty) {
      this.persistCircuitState();
    }

    this.lastFlushMinute = currentMinute;
  }

  private consumeRequestBudget(nowMs: number): Response | null {
    if (this.circuitState.trippedUntilMs > nowMs) {
      return buildCircuitBreakerResponse(
        this.circuitState.trippedUntilMs,
        nowMs,
      );
    }

    const utcDay = getUtcDay(nowMs);
    const utcMonth = getUtcMonth(utcDay);

    if (this.circuitState.utcDay !== utcDay) {
      this.circuitState.utcDay = utcDay;
      this.circuitState.dailyCount = 0;
    }
    if (this.circuitState.utcMonth !== utcMonth) {
      this.circuitState.utcMonth = utcMonth;
      this.circuitState.monthlyCount = 0;
    }
    if (
      this.circuitState.trippedUntilMs > 0 &&
      this.circuitState.trippedUntilMs <= nowMs
    ) {
      this.circuitState.trippedUntilMs = 0;
    }

    this.circuitState.dailyCount += 1;
    this.circuitState.monthlyCount += 1;
    this.circuitDirty = true;

    let trippedUntilMs = 0;
    if (this.circuitState.monthlyCount > this.monthlyRequestCap) {
      trippedUntilMs = nextUtcMonthStartMs(nowMs);
    } else if (this.circuitState.dailyCount > this.dailyRequestCap) {
      trippedUntilMs = nextUtcDayStartMs(nowMs);
    }

    if (trippedUntilMs > 0) {
      this.circuitState.trippedUntilMs = trippedUntilMs;
      this.persistCircuitState();
      return buildCircuitBreakerResponse(trippedUntilMs, nowMs);
    }

    return null;
  }

  private recordObservation(
    obs: NormalizedObservation,
    currentMinute: number,
  ): void {
    const slotIndex =
      ((currentMinute % RING_SLOT_COUNT) + RING_SLOT_COUNT) % RING_SLOT_COUNT;
    let slot = this.slots[slotIndex];
    if (!slot || slot.minuteEpoch !== currentMinute) {
      slot = { minuteEpoch: currentMinute, counts: {} };
      this.slots[slotIndex] = slot;
    }

    const key = makeCounterKey(obs);
    const existing = slot.counts[key];
    if (existing) {
      existing[0] += obs.cache_hit ? 1 : 0;
      existing[1] += 1;
    } else {
      slot.counts[key] = [obs.cache_hit ? 1 : 0, 1];
    }

    this.dirtySlots.add(slotIndex);
  }

  private buildSnapshot(query: WeatherQuery, nowMs: number): WeatherSnapshot {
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

    for (const slot of this.slots) {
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

  async fetch(request: Request): Promise<Response> {
    this.ensureInitialized();
    const url = new URL(request.url);
    const nowMs = this.now();
    const currentMinute = Math.floor(nowMs / 60_000);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, id: this.state.id.toString() });
    }

    if (request.method === "POST" && url.pathname === "/observe") {
      const blocked = this.consumeRequestBudget(nowMs);
      if (blocked) {
        return blocked;
      }

      const payload = (await request.json()) as ObservePayload;
      this.recordObservation(payload.observation, currentMinute);
      this.maybeFlushCheckpoint(currentMinute);

      const snapshot = this.buildSnapshot(payload.query, nowMs);
      const responseBody: ObservationResponse = {
        accepted: true,
        normalized_model: payload.observation.model,
        region: payload.observation.region,
        snapshot,
      };
      return Response.json(responseBody, {
        status: 200,
        headers: { "Cache-Control": "no-store" },
      });
    }

    if (request.method === "POST" && url.pathname === "/weather") {
      const blocked = this.consumeRequestBudget(nowMs);
      if (blocked) {
        return blocked;
      }

      const payload = (await request.json()) as WeatherPayload;
      this.maybeFlushCheckpoint(currentMinute);

      const snapshot = this.buildSnapshot(payload.query, nowMs);
      return Response.json(snapshot, {
        status: 200,
      });
    }

    return Response.json(
      { error: "not_found", message: "Unknown DO endpoint" },
      { status: 404 },
    );
  }
}
