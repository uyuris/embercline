import { buildCircuitBreakerResponse } from "./circuit-breaker.ts";
import {
  buildObservationResponse,
  buildWeatherSnapshot,
  createEmptyRingSlots,
  type InternalRingPayload,
  isValidRingSlot,
  MAX_ACTIVE_MODELS,
  MAX_ACTIVE_ROUTES,
  MAX_KEYS_PER_SLOT,
  parseMinSeriesSamples,
  parsePositiveIntSetting,
  RING_SLOT_COUNT,
  type RingSlot,
  recordRingObservation,
} from "./ring-aggregator.ts";
import type {
  CoarseRegion,
  Env,
  NormalizedObservation,
  WeatherQuery,
  WeatherSnapshot,
} from "./types.ts";

/** Caps on written SQLite rows. A day stays within the 100,000 rows of Workers Free. */
export const DAILY_WRITE_CAP = 90_000;
export const MONTHLY_WRITE_CAP = 27_000_000;
export { RING_SLOT_COUNT };

export interface WeatherDOOptions {
  dailyWriteCap?: number;
  monthlyWriteCap?: number;
  minSeriesSamples?: number;
  maxActiveModels?: number;
  maxActiveRoutes?: number;
  maxKeysPerSlot?: number;
  now?: () => number;
}

interface CircuitState {
  utcDay: string;
  dailyCount: number;
  utcMonth: string;
  monthlyCount: number;
  trippedUntilMs: number;
}

interface TableRow {
  [key: string]: SqlStorageValue;
  name: string;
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

interface ObservePayload {
  observations: NormalizedObservation[];
  query: WeatherQuery | null;
  caller_region: CoarseRegion;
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

function internalErrorResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "internal_error",
      message: "Internal server error",
    }),
    {
      status: 500,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      },
    },
  );
}

function createCircuitState(nowMs: number): CircuitState {
  const utcDay = getUtcDay(nowMs);
  return {
    utcDay,
    dailyCount: 0,
    utcMonth: getUtcMonth(utcDay),
    monthlyCount: 0,
    trippedUntilMs: 0,
  };
}

export class EmberclineWeatherDO {
  private readonly state: DurableObjectState;
  private readonly dailyWriteCap: number;
  private readonly monthlyWriteCap: number;
  private readonly minSeriesSamples: number;
  private readonly maxActiveModels: number;
  private readonly maxActiveRoutes: number;
  private readonly maxKeysPerSlot: number;
  private readonly now: () => number;

  private initialized = false;
  private tablesExist = false;
  private slots: Array<RingSlot | null> = createEmptyRingSlots();
  private circuitState: CircuitState;

  constructor(
    state: DurableObjectState,
    env?: Env,
    options?: WeatherDOOptions,
  ) {
    this.state = state;
    this.dailyWriteCap =
      options?.dailyWriteCap !== undefined
        ? validatePositiveCap(options.dailyWriteCap, "dailyWriteCap")
        : parsePositiveIntSetting(
            env?.EMBERCLINE_DAILY_WRITE_CAP,
            "EMBERCLINE_DAILY_WRITE_CAP",
            DAILY_WRITE_CAP,
          );
    this.monthlyWriteCap =
      options?.monthlyWriteCap !== undefined
        ? validatePositiveCap(options.monthlyWriteCap, "monthlyWriteCap")
        : parsePositiveIntSetting(
            env?.EMBERCLINE_MONTHLY_WRITE_CAP,
            "EMBERCLINE_MONTHLY_WRITE_CAP",
            MONTHLY_WRITE_CAP,
          );
    this.minSeriesSamples =
      options?.minSeriesSamples !== undefined
        ? validatePositiveCap(options.minSeriesSamples, "minSeriesSamples")
        : parseMinSeriesSamples(env?.EMBERCLINE_MIN_SERIES_SAMPLES);
    this.maxActiveModels = validatePositiveCap(
      options?.maxActiveModels ?? MAX_ACTIVE_MODELS,
      "maxActiveModels",
    );
    this.maxActiveRoutes = validatePositiveCap(
      options?.maxActiveRoutes ?? MAX_ACTIVE_ROUTES,
      "maxActiveRoutes",
    );
    this.maxKeysPerSlot = validatePositiveCap(
      options?.maxKeysPerSlot ?? MAX_KEYS_PER_SLOT,
      "maxKeysPerSlot",
    );
    this.now = options?.now ?? Date.now;

    this.circuitState = createCircuitState(this.now());
  }

  private createTables(): void {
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
  }

  /**
   * Loads the committed state with reads only, so that GET keeps serving it while
   * SQLite rejects writes. An unreadable slot row is ignored until its slot is rewritten.
   */
  private ensureInitialized(): void {
    if (this.initialized) {
      return;
    }
    this.slots = createEmptyRingSlots();
    this.circuitState = createCircuitState(this.now());
    const sql = this.state.storage.sql;
    this.tablesExist =
      sql
        .exec<TableRow>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ring_slots', 'circuit_state')",
        )
        .toArray().length === 2;
    if (!this.tablesExist) {
      this.initialized = true;
      return;
    }

    const slotRows = sql
      .exec<RingSlotRow>(
        "SELECT slot, minute_epoch, payload FROM ring_slots WHERE slot >= 0 AND slot < 60",
      )
      .toArray();
    for (const row of slotRows) {
      const slotIndex = Number(row.slot);
      if (slotIndex < 0 || slotIndex >= RING_SLOT_COUNT) {
        continue;
      }
      const minuteEpoch = Number(row.minute_epoch);
      if (!Number.isInteger(minuteEpoch)) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.payload));
      } catch {
        continue;
      }
      const slot: unknown =
        parsed !== null && typeof parsed === "object"
          ? { ...parsed, minuteEpoch }
          : null;
      if (isValidRingSlot(slot)) {
        this.slots[slotIndex] = slot;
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
  }

  private persistSlot(slotIndex: number): void {
    const sql = this.state.storage.sql;
    const slot = this.slots[slotIndex];
    if (!slot) {
      throw new Error(`Ring slot ${slotIndex} has no data to save`);
    }
    sql.exec(
      `INSERT OR REPLACE INTO ring_slots (slot, minute_epoch, payload)
       VALUES (?, ?, ?)`,
      slotIndex,
      slot.minuteEpoch,
      JSON.stringify({
        counts: slot.counts,
        evictedSamples: slot.evictedSamples,
      }),
    );
  }

  private startWritePeriod(nowMs: number): void {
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
    this.circuitState.trippedUntilMs = 0;
  }

  /** Returns when writes may resume if `rows` more rows exceed a cap, or 0 if they fit. */
  private blockedUntilMs(rows: number, nowMs: number): number {
    if (this.circuitState.monthlyCount + rows > this.monthlyWriteCap) {
      return nextUtcMonthStartMs(nowMs);
    }
    if (this.circuitState.dailyCount + rows > this.dailyWriteCap) {
      return nextUtcDayStartMs(nowMs);
    }
    return 0;
  }

  /**
   * Records the observations of one request. Every mutated slot row and the
   * circuit_state row commit in one transaction, and the caps count those rows.
   * A request that would exceed a cap saves only the tripped circuit_state row.
   * Whenever the slots are not saved, memory is discarded so that the next request
   * reloads the committed state.
   */
  private commitObservations(
    observations: NormalizedObservation[],
    nowMs: number,
  ): Response | null {
    if (this.circuitState.trippedUntilMs > nowMs) {
      return buildCircuitBreakerResponse(
        this.circuitState.trippedUntilMs,
        nowMs,
      );
    }
    const receivedEpochSeconds = Math.floor(nowMs / 1000);
    let saved = false;
    try {
      const trippedUntilMs = this.state.storage.transactionSync(() => {
        if (!this.tablesExist) {
          this.createTables();
        }
        this.startWritePeriod(nowMs);
        const mutatedSlots = new Set<number>();
        for (const obs of observations) {
          recordRingObservation(this.slots, obs, receivedEpochSeconds, {
            maxActiveModels: this.maxActiveModels,
            maxActiveRoutes: this.maxActiveRoutes,
            maxKeysPerSlot: this.maxKeysPerSlot,
            onSlotMutated: (slotIndex) => {
              mutatedSlots.add(slotIndex);
            },
          });
        }
        const blockedUntilMs = this.blockedUntilMs(
          mutatedSlots.size + 1,
          nowMs,
        );
        if (blockedUntilMs > 0) {
          mutatedSlots.clear();
        }
        for (const slotIndex of mutatedSlots) {
          this.persistSlot(slotIndex);
        }
        this.circuitState.dailyCount += mutatedSlots.size + 1;
        this.circuitState.monthlyCount += mutatedSlots.size + 1;
        this.circuitState.trippedUntilMs = blockedUntilMs;
        this.persistCircuitState();
        return blockedUntilMs;
      });
      this.tablesExist = true;
      saved = trippedUntilMs === 0;
      return saved ? null : buildCircuitBreakerResponse(trippedUntilMs, nowMs);
    } finally {
      if (!saved) {
        this.initialized = false;
      }
    }
  }

  private buildSnapshot(
    query: WeatherQuery,
    callerRegion: CoarseRegion,
    nowMs: number,
  ): WeatherSnapshot {
    return buildWeatherSnapshot(this.slots, query, callerRegion, nowMs, {
      minSeriesSamples: this.minSeriesSamples,
    });
  }

  private buildActiveRingPayload(nowMs: number): InternalRingPayload {
    const currentMinute = Math.floor(nowMs / 60_000);
    const minRingMinute = currentMinute - (RING_SLOT_COUNT - 1);
    const activeSlots: RingSlot[] = [];
    for (const slot of this.slots) {
      if (
        slot &&
        slot.minuteEpoch >= minRingMinute &&
        slot.minuteEpoch <= currentMinute
      ) {
        activeSlots.push(slot);
      }
    }
    return {
      generated_at_ms: nowMs,
      slots: activeSlots,
    };
  }

  async fetch(request: Request): Promise<Response> {
    try {
      this.ensureInitialized();
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true, id: this.state.id.toString() });
      }

      if (request.method === "POST" && url.pathname === "/observe") {
        const payload = (await request.json()) as ObservePayload;
        // A concurrent request may have failed to commit while the body was read.
        this.ensureInitialized();
        const nowMs = this.now();
        const blocked = this.commitObservations(payload.observations, nowMs);
        if (blocked) {
          return blocked;
        }

        const responseBody = buildObservationResponse(
          payload.observations,
          true,
        );
        if (payload.query !== null) {
          responseBody.snapshot = this.buildSnapshot(
            payload.query,
            payload.caller_region,
            nowMs,
          );
        }
        return Response.json(responseBody, {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        });
      }

      if (request.method === "GET" && url.pathname === "/internal/ring") {
        const ringPayload = this.buildActiveRingPayload(this.now());
        return Response.json(ringPayload, {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        });
      }

      return Response.json(
        { error: "not_found", message: "Unknown DO endpoint" },
        { status: 404 },
      );
    } catch {
      return internalErrorResponse();
    }
  }
}
