import { buildCircuitBreakerResponse } from "./circuit-breaker.ts";
import {
  buildRateLimitResponse,
  type HashedSource,
  SourceSendLimiter,
} from "./rate-limit.ts";
import {
  buildObservationResponse,
  buildWeatherSnapshot,
  createEmptyRingSlots,
  dropInactiveSlots,
  type InternalRingPayload,
  MAX_ACTIVE_KEYS,
  MAX_ACTIVE_MODELS,
  parseMinSeriesSamples,
  parsePositiveIntSetting,
  RING_SLOT_COUNT,
  type RingSlot,
  recordRingObservations,
  restoreRingSlot,
  ringSlotIndex,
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
  maxActiveKeys?: number;
  now?: () => number;
}

interface CircuitState {
  utc_day: string;
  daily_count: number;
  utc_month: string;
  monthly_count: number;
  tripped_until_ms: number;
}

/** The JSON of the only saved row. */
interface SavedState {
  slots: RingSlot[];
  circuit: CircuitState;
}

interface TableRow {
  [key: string]: SqlStorageValue;
  name: string;
}

interface StateRow {
  [key: string]: SqlStorageValue;
  payload: string;
}

interface ObservePayload {
  observations: NormalizedObservation[];
  query: WeatherQuery | null;
  caller_region: CoarseRegion;
  /** Normalized address of the sender. Only its salted hash is kept, in memory. */
  source: string;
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
    utc_day: utcDay,
    daily_count: 0,
    utc_month: getUtcMonth(utcDay),
    monthly_count: 0,
    tripped_until_ms: 0,
  };
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isValidCircuitState(value: unknown): value is CircuitState {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.utc_day === "string" &&
    typeof obj.utc_month === "string" &&
    isCount(obj.daily_count) &&
    isCount(obj.monthly_count) &&
    isCount(obj.tripped_until_ms)
  );
}

function parseSavedState(payload: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(payload);
    return parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export class EmberclineWeatherDO {
  private readonly state: DurableObjectState;
  private readonly dailyWriteCap: number;
  private readonly monthlyWriteCap: number;
  private readonly minSeriesSamples: number;
  private readonly maxActiveModels: number;
  private readonly maxActiveKeys: number;
  private readonly now: () => number;

  private initialized = false;
  private tableExists = false;
  private slots: Array<RingSlot | null> = createEmptyRingSlots();
  private circuitState: CircuitState;
  private readonly sourceLimiter = new SourceSendLimiter();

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
    this.maxActiveKeys = validatePositiveCap(
      options?.maxActiveKeys ?? MAX_ACTIVE_KEYS,
      "maxActiveKeys",
    );
    this.now = options?.now ?? Date.now;

    this.circuitState = createCircuitState(this.now());
  }

  private createTable(): void {
    const sql = this.state.storage.sql;
    sql.exec("DROP TABLE IF EXISTS ring_slots");
    sql.exec("DROP TABLE IF EXISTS circuit_state");
    sql.exec(`
      CREATE TABLE weather_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        payload TEXT NOT NULL
      )
    `);
  }

  /**
   * Loads the committed state with reads only, so that GET keeps serving it while
   * SQLite rejects writes. An invalid count, slot, or circuit state is left out, and the
   * next write replaces the row.
   */
  private ensureInitialized(): void {
    if (this.initialized) {
      return;
    }
    this.slots = createEmptyRingSlots();
    this.circuitState = createCircuitState(this.now());
    const sql = this.state.storage.sql;
    this.tableExists =
      sql
        .exec<TableRow>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'weather_state'",
        )
        .toArray().length === 1;
    const row = this.tableExists
      ? sql
          .exec<StateRow>("SELECT payload FROM weather_state WHERE id = 1")
          .toArray()[0]
      : undefined;
    if (row) {
      const { slots, circuit } = parseSavedState(row.payload);
      for (const saved of Array.isArray(slots) ? slots : []) {
        const slot = restoreRingSlot(saved);
        if (slot) {
          this.slots[ringSlotIndex(slot.minuteEpoch)] = slot;
        }
      }
      if (isValidCircuitState(circuit)) {
        this.circuitState = circuit;
      }
    }
    this.initialized = true;
  }

  private saveState(): void {
    const saved: SavedState = {
      slots: this.slots.filter((slot) => slot !== null),
      circuit: this.circuitState,
    };
    this.state.storage.sql.exec(
      "INSERT OR REPLACE INTO weather_state (id, payload) VALUES (1, ?)",
      JSON.stringify(saved),
    );
  }

  private startWritePeriod(nowMs: number): void {
    const utcDay = getUtcDay(nowMs);
    const utcMonth = getUtcMonth(utcDay);

    if (this.circuitState.utc_day !== utcDay) {
      this.circuitState.utc_day = utcDay;
      this.circuitState.daily_count = 0;
    }
    if (this.circuitState.utc_month !== utcMonth) {
      this.circuitState.utc_month = utcMonth;
      this.circuitState.monthly_count = 0;
    }
  }

  /** Returns when writes may resume if one more row exceeds a cap, or 0 if it fits. */
  private blockedUntilMs(nowMs: number): number {
    if (this.circuitState.monthly_count >= this.monthlyWriteCap) {
      return nextUtcMonthStartMs(nowMs);
    }
    if (this.circuitState.daily_count >= this.dailyWriteCap) {
      return nextUtcDayStartMs(nowMs);
    }
    return 0;
  }

  /**
   * Records the observations of one request by writing the single row once. A request over
   * a cap writes the row with the tripped circuit state and without its observations.
   * If the write fails, memory is discarded so that the next request reloads the committed
   * state.
   */
  private commitObservations(
    observations: NormalizedObservation[],
    source: HashedSource,
    nowMs: number,
  ): Response | null {
    if (this.circuitState.tripped_until_ms > nowMs) {
      return buildCircuitBreakerResponse(
        this.circuitState.tripped_until_ms,
        nowMs,
      );
    }
    const retryAfterSeconds = this.sourceLimiter.retryAfterSeconds(
      source,
      nowMs,
    );
    if (retryAfterSeconds > 0) {
      return buildRateLimitResponse(retryAfterSeconds);
    }
    try {
      this.state.storage.transactionSync(() => {
        if (!this.tableExists) {
          this.createTable();
        }
        this.startWritePeriod(nowMs);
        const blockedUntilMs = this.blockedUntilMs(nowMs);
        if (blockedUntilMs > 0) {
          dropInactiveSlots(this.slots, Math.floor(nowMs / 60_000));
        } else {
          recordRingObservations(
            this.slots,
            observations,
            Math.floor(nowMs / 1000),
            {
              maxActiveModels: this.maxActiveModels,
              maxActiveKeys: this.maxActiveKeys,
            },
          );
        }
        this.circuitState.daily_count += 1;
        this.circuitState.monthly_count += 1;
        this.circuitState.tripped_until_ms = blockedUntilMs;
        this.saveState();
      });
    } catch (err) {
      this.initialized = false;
      throw err;
    }
    this.tableExists = true;
    if (this.circuitState.tripped_until_ms > 0) {
      return buildCircuitBreakerResponse(
        this.circuitState.tripped_until_ms,
        nowMs,
      );
    }
    this.sourceLimiter.recordAccepted(source, nowMs);
    return null;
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
        if (typeof payload.source !== "string" || payload.source === "") {
          throw new Error("source is required");
        }
        let source: HashedSource;
        let nowMs: number;
        do {
          source = await this.sourceLimiter.hashSource(
            payload.source,
            this.now(),
          );
          nowMs = this.now();
        } while (!this.sourceLimiter.isCurrent(source, nowMs));
        // No await from here to the response: a concurrent request may have failed to
        // commit before, and none can come between the limit check and the count.
        this.ensureInitialized();
        const blocked = this.commitObservations(
          payload.observations,
          source,
          nowMs,
        );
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
        const nowMs = this.now();
        this.sourceLimiter.dropExpiredPeriods(nowMs);
        const ringPayload = this.buildActiveRingPayload(nowMs);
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
