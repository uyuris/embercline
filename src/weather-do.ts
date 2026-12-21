import { buildCircuitBreakerResponse } from "./circuit-breaker.ts";
import {
  buildWeatherSnapshot,
  CardinalityLimitError,
  createEmptyRingSlots,
  type InternalRingPayload,
  isValidSlotCounts,
  MAX_ACTIVE_MODELS,
  MAX_ACTIVE_ROUTES,
  MAX_KEYS_PER_SLOT,
  parseMinSeriesSamples,
  RING_SLOT_COUNT,
  type RingSlot,
  recordRingObservation,
} from "./ring-aggregator.ts";
import type {
  Env,
  NormalizedObservation,
  ObservationResponse,
  WeatherQuery,
  WeatherSnapshot,
} from "./types.ts";

export const DAILY_REQUEST_CAP = 500_000;
export const MONTHLY_REQUEST_CAP = 15_000_000;
export const ALARM_FLUSH_DELAY_MS = 15_000;
export { RING_SLOT_COUNT };

export interface WeatherDOOptions {
  dailyRequestCap?: number;
  monthlyRequestCap?: number;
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
  observation: NormalizedObservation;
  query: WeatherQuery;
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

export class EmberclineWeatherDO {
  private readonly state: DurableObjectState;
  private readonly dailyRequestCap: number;
  private readonly monthlyRequestCap: number;
  private readonly minSeriesSamples: number;
  private readonly maxActiveModels: number;
  private readonly maxActiveRoutes: number;
  private readonly maxKeysPerSlot: number;
  private readonly now: () => number;

  private initialized = false;
  private readonly slots: Array<RingSlot | null> = createEmptyRingSlots();
  private readonly dirtySlots = new Set<number>();
  private lastFlushMinute = -1;
  private circuitDirty = false;
  private circuitState: CircuitState;

  constructor(
    state: DurableObjectState,
    env?: Env,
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
      if (slotIndex < 0 || slotIndex >= RING_SLOT_COUNT) {
        continue;
      }
      const minuteEpoch = Number(row.minute_epoch);
      if (!Number.isInteger(minuteEpoch)) {
        sql.exec("DELETE FROM ring_slots WHERE slot = ?", slotIndex);
        this.slots[slotIndex] = null;
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.payload));
      } catch {
        sql.exec("DELETE FROM ring_slots WHERE slot = ?", slotIndex);
        this.slots[slotIndex] = null;
        continue;
      }
      if (!isValidSlotCounts(parsed)) {
        sql.exec("DELETE FROM ring_slots WHERE slot = ?", slotIndex);
        this.slots[slotIndex] = null;
        continue;
      }
      this.slots[slotIndex] = {
        minuteEpoch,
        counts: parsed,
      };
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

  private flushDirtyToSqlite(currentMinute: number): void {
    if (this.dirtySlots.size === 0 && !this.circuitDirty) {
      return;
    }

    const sql = this.state.storage.sql;
    for (const slotIndex of this.dirtySlots) {
      const slot = this.slots[slotIndex];
      if (!slot || Object.keys(slot.counts).length === 0) {
        sql.exec("DELETE FROM ring_slots WHERE slot = ?", slotIndex);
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

    this.lastFlushMinute = Math.max(this.lastFlushMinute, currentMinute);
  }

  private async maybeFlushCheckpoint(
    currentMinute: number,
    nowMs: number,
  ): Promise<void> {
    if (this.dirtySlots.size === 0 && !this.circuitDirty) {
      return;
    }
    if (this.lastFlushMinute < currentMinute) {
      this.flushDirtyToSqlite(currentMinute);
      return;
    }
    const existingAlarm = await this.state.storage.getAlarm();
    if (existingAlarm === null) {
      await this.state.storage.setAlarm(nowMs + ALARM_FLUSH_DELAY_MS);
    }
  }

  async alarm(): Promise<void> {
    this.ensureInitialized();
    const currentMinute = Math.floor(this.now() / 60_000);
    this.flushDirtyToSqlite(currentMinute);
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
    recordRingObservation(this.slots, obs, currentMinute, {
      minSeriesSamples: this.minSeriesSamples,
      maxActiveModels: this.maxActiveModels,
      maxActiveRoutes: this.maxActiveRoutes,
      maxKeysPerSlot: this.maxKeysPerSlot,
      onSlotMutated: (mutatedSlotIndex) => {
        this.dirtySlots.add(mutatedSlotIndex);
      },
    });
  }

  private buildSnapshot(query: WeatherQuery, nowMs: number): WeatherSnapshot {
    return buildWeatherSnapshot(this.slots, query, nowMs, {
      minSeriesSamples: this.minSeriesSamples,
    });
  }

  private buildActiveRingPayload(
    currentMinute: number,
    nowMs: number,
  ): InternalRingPayload {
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
        try {
          this.recordObservation(payload.observation, currentMinute);
        } catch (err) {
          if (err instanceof CardinalityLimitError) {
            await this.maybeFlushCheckpoint(currentMinute, nowMs);
            return Response.json(
              { error: err.code, message: err.message },
              {
                status: err.status,
                headers: { "Cache-Control": "no-store" },
              },
            );
          }
          throw err;
        }
        await this.maybeFlushCheckpoint(currentMinute, nowMs);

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

      if (request.method === "GET" && url.pathname === "/internal/ring") {
        const blocked = this.consumeRequestBudget(nowMs);
        if (blocked) {
          return blocked;
        }

        await this.maybeFlushCheckpoint(currentMinute, nowMs);
        const ringPayload = this.buildActiveRingPayload(currentMinute, nowMs);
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
