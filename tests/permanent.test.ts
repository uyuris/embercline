import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  BASE_MODEL_RE as CLIENT_BASE_MODEL_RE,
  EFFORT_SUFFIX_RE as CLIENT_EFFORT_SUFFIX_RE,
  ROUTE_RE as CLIENT_ROUTE_RE,
  classifyReadRatioBand,
  normalizeBaseModel as clientNormalizeBaseModel,
  evaluateTranscriptPairs,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_GAP_SECONDS,
  validateWeatherQueryParams,
} from "../client/filter.mjs";
import {
  checkEdgeCircuitBreaker,
  resetEdgeCircuitBreakerMemory,
} from "../src/circuit-breaker.ts";
import {
  createWorkerHandler,
  MAX_POST_BODY_BYTES,
  RING_EDGE_CACHE_URL,
} from "../src/index.ts";
import {
  BASE_MODEL_RE,
  EFFORT_SUFFIX_RE,
  normalizeBaseModel,
  ROUTE_RE,
  ValidationError,
  validateObservationInput,
  validateObservationRequestBody,
  validateWeatherQueryFromJson,
  validateWeatherQueryFromSearchParams,
} from "../src/normalize.ts";
import {
  ClientRateLimiter,
  GET_WEATHER_LIMIT,
  MAX_RATE_LIMIT_ENTRIES,
  POST_OBSERVATIONS_LIMIT,
} from "../src/rate-limit.ts";
import {
  buildWeatherSnapshot,
  CardinalityLimitError,
  createEmptyRingSlots,
  MIN_PUBLIC_SERIES_SAMPLES,
  parseMinSeriesSamples,
  RING_SLOT_COUNT,
  recordRingObservation,
} from "../src/ring-aggregator.ts";
import type { Env, WeatherSnapshot } from "../src/types.ts";
import {
  ALARM_FLUSH_DELAY_MS,
  EmberclineWeatherDO,
} from "../src/weather-do.ts";
import { aggregateModelHeatmaps } from "../web/src/heatmap.ts";

interface SyntheticResponse {
  step_index: number;
  epoch: number;
  model: string;
  input_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
}

function makeResponse(
  step_index: number,
  epoch: number,
  model: string,
  input_tokens: number,
  cache_read_tokens: number,
): SyntheticResponse {
  return {
    step_index,
    epoch,
    model,
    input_tokens,
    cache_read_tokens,
    total_tokens: input_tokens + cache_read_tokens,
  };
}

describe("Embercline permanent aggregation pipeline (c)", () => {
  it("extracts consecutive pairs, enforces all self-inflicted exclusions, and classifies 50% boundary", () => {
    // Direct band boundary verification
    assert.equal(classifyReadRatioBand(0, 1000), "0");
    assert.equal(classifyReadRatioBand(249, 1000), "1_25");
    assert.equal(classifyReadRatioBand(250, 1000), "25_50");
    assert.equal(classifyReadRatioBand(500, 1000), "25_50");
    assert.equal(classifyReadRatioBand(501, 1000), "50_75");
    assert.equal(classifyReadRatioBand(749, 1000), "50_75");
    assert.equal(classifyReadRatioBand(750, 1000), "75_100");
    assert.equal(classifyReadRatioBand(1000, 1000), "75_100");

    const baseEpoch = 1_760_000_000;
    const settingsHashA = "hash-a";
    const settingsHashB = "hash-b";

    const scan = {
      responses: [
        // 1. First turn -> excluded (first_turn)
        makeResponse(1, baseEpoch, "gemini-4-neon-medium", 1000, 0),
        // 2. Exact 50% boundary (500/1000) -> accepted, cache_hit=false, band="25_50"
        makeResponse(2, baseEpoch + 60, "gemini-4-neon-medium", 500, 500),
        // 3. Just above 50% boundary (501/1000) -> accepted, cache_hit=true, band="50_75"
        makeResponse(3, baseEpoch + 120, "gemini-4-neon-medium", 499, 501),
        // 4. Effort suffix change (medium -> high) -> excluded (model_mismatch)
        makeResponse(4, baseEpoch + 180, "gemini-4-neon-high", 200, 900),
        // 5. Same high model, settings change at step 5 -> excluded (user_settings_change)
        makeResponse(6, baseEpoch + 240, "gemini-4-neon-high", 200, 900),
        // 6. Total tokens decreased (1100 -> 1000) -> excluded (input_tokens_decreased)
        makeResponse(7, baseEpoch + 300, "gemini-4-neon-high", 200, 800),
        // 7. Non-positive total tokens (0) -> excluded (input_tokens_decreased)
        makeResponse(8, baseEpoch + 360, "gemini-4-neon-high", 0, 0),
        // 8. Negative gap (-1s) -> excluded (gap_out_of_range)
        makeResponse(9, baseEpoch + 359, "gemini-4-neon-high", 100, 900),
        // 9. Switch to new valid model -> excluded (model_mismatch)
        makeResponse(10, baseEpoch + 420, "claude-opus-5-high", 250, 750),
        // 10. Consecutive new valid model -> accepted with effort stripped
        makeResponse(11, baseEpoch + 480, "claude-opus-5-high", 250, 750),
        // 11. Switch to invalid model format -> excluded (model_mismatch)
        makeResponse(12, baseEpoch + 540, "bad/model", 250, 750),
        // 12. Consecutive invalid model format -> excluded (unsupported_model)
        makeResponse(13, baseEpoch + 580, "bad/model", 250, 750),
      ],
      settingsChangeSteps: [5],
      bytesRead: 0,
    };

    const result = evaluateTranscriptPairs(scan, {
      cursor: null,
      currentSettingsHash: settingsHashA,
      nowEpoch: baseEpoch + 600,
    });

    const reasons = result.evaluations.map((e) => [
      e.step_index,
      e.accepted,
      e.reason,
    ]);
    assert.deepEqual(reasons, [
      [1, false, "first_turn"],
      [2, true, null],
      [3, true, null],
      [4, false, "model_mismatch"],
      [6, false, "user_settings_change"],
      [7, false, "input_tokens_decreased"],
      [8, false, "input_tokens_decreased"],
      [9, false, "gap_out_of_range"],
      [10, false, "model_mismatch"],
      [11, true, null],
      [12, false, "model_mismatch"],
      [13, false, "unsupported_model"],
    ]);

    assert.equal(result.observations.length, 3);
    assert.deepEqual(result.observations[0], {
      model: "gemini-4-neon",
      route: "agy-cli",
      gap_seconds: 60,
      cache_hit: false,
      read_ratio_band: "25_50",
    });
    assert.deepEqual(result.observations[1], {
      model: "gemini-4-neon",
      route: "agy-cli",
      gap_seconds: 60,
      cache_hit: true,
      read_ratio_band: "50_75",
    });
    assert.deepEqual(result.observations[2], {
      model: "claude-opus-5",
      route: "agy-cli",
      gap_seconds: 60,
      cache_hit: true,
      read_ratio_band: "75_100",
    });

    // Client regex constants match server normalize.ts exactly
    assert.equal(CLIENT_EFFORT_SUFFIX_RE.source, EFFORT_SUFFIX_RE.source);
    assert.equal(CLIENT_BASE_MODEL_RE.source, BASE_MODEL_RE.source);
    assert.equal(CLIENT_ROUTE_RE.source, ROUTE_RE.source);

    // Client format-based model validation & single effort suffix strip
    assert.equal(clientNormalizeBaseModel("gpt-5"), "gpt-5");
    assert.equal(
      clientNormalizeBaseModel("  Claude-Opus-4.5-high "),
      "claude-opus-4.5",
    );
    assert.equal(
      clientNormalizeBaseModel("model-a-high-medium"),
      "model-a-high",
    );
    for (const badModel of [
      "",
      "a",
      "a".repeat(65),
      "-bad",
      "bad-",
      "model/1",
      "model name",
      "-high",
      "a-low",
    ]) {
      assert.equal(clientNormalizeBaseModel(badModel), null);
    }

    // Shared CLI weather query argument validator
    assert.deepEqual(
      validateWeatherQueryParams({
        resolution: "5",
        window: "30",
        model: "GPT-5-high",
        region: "APAC",
        route: "agy-cli",
      }),
      {
        resolution_minutes: 5,
        window_minutes: 30,
        model: "gpt-5",
        region: "APAC",
        route: "agy-cli",
      },
    );
    assert.throws(() => validateWeatherQueryParams({ model: "bad/model" }));
    assert.throws(() => validateWeatherQueryParams({ region: "JP" }));
    assert.throws(() => validateWeatherQueryParams({ route: "BAD ROUTE" }));
    assert.throws(() => validateWeatherQueryParams({ resolution: "11" }));
    assert.throws(() => validateWeatherQueryParams({ window: "4" }));

    // Gap boundary: 3601s -> excluded (gap_out_of_range), exact 3600s -> accepted
    const gapBoundaryOver = evaluateTranscriptPairs(
      {
        responses: [
          makeResponse(12, baseEpoch + 3960, "gemini-4-neon-high", 100, 900),
        ],
        settingsChangeSteps: [],
        bytesRead: 0,
      },
      {
        cursor: {
          last_step_index: 9,
          last_epoch: baseEpoch + 359,
          last_model: "gemini-4-neon-high",
          last_total_tokens: 1000,
          last_settings_hash: settingsHashA,
          updated_epoch: baseEpoch + 359,
        },
        currentSettingsHash: settingsHashA,
        nowEpoch: baseEpoch + 3960,
      },
    );
    assert.equal(gapBoundaryOver.observations.length, 0);
    assert.equal(gapBoundaryOver.evaluations[0]?.reason, "gap_out_of_range");
    assert.equal(gapBoundaryOver.nextCursor?.last_step_index, 12);

    const gapBoundaryExact = evaluateTranscriptPairs(
      {
        responses: [
          makeResponse(13, baseEpoch + 7560, "gemini-4-neon-high", 250, 750),
        ],
        settingsChangeSteps: [],
        bytesRead: 0,
      },
      {
        cursor: gapBoundaryOver.nextCursor,
        currentSettingsHash: settingsHashA,
        nowEpoch: baseEpoch + 7560,
      },
    );
    assert.equal(gapBoundaryExact.observations.length, 1);
    assert.deepEqual(gapBoundaryExact.observations[0], {
      model: "gemini-4-neon",
      route: "agy-cli",
      gap_seconds: 3600,
      cache_hit: true,
      read_ratio_band: "75_100",
    });

    // Local settings hash change across cursor -> excluded (settings_hash_changed)
    const nextScan = {
      responses: [
        makeResponse(14, baseEpoch + 7740, "gemini-4-neon-high", 200, 800),
      ],
      settingsChangeSteps: [],
      bytesRead: 0,
    };
    const hashChanged = evaluateTranscriptPairs(nextScan, {
      cursor: {
        last_step_index: 13,
        last_epoch: baseEpoch + 7560,
        last_model: "gemini-4-neon-high",
        last_total_tokens: 1000,
        last_settings_hash: settingsHashA,
        updated_epoch: baseEpoch + 7560,
      },
      currentSettingsHash: settingsHashB,
      nowEpoch: baseEpoch + 7750,
    });
    assert.equal(hashChanged.observations.length, 0);
    assert.equal(hashChanged.evaluations[0]?.reason, "settings_hash_changed");

    // 60-minute freshness guard: stale_observation (>3600s old), future_observation (>300s ahead),
    // exact boundaries accepted, and cursor advances even on excluded turns.
    assert.equal(MAX_GAP_SECONDS, 3600);
    assert.equal(MAX_FUTURE_SKEW_SECONDS, 300);

    const freshnessNow = baseEpoch + 20_000;
    const freshnessScan = {
      responses: [
        // Step 1: older first turn
        makeResponse(1, freshnessNow - 3700, "gemini-4-neon-medium", 1000, 0),
        // Step 2: 3601s old -> stale_observation (prev & cursor still advance)
        makeResponse(
          2,
          freshnessNow - MAX_GAP_SECONDS - 1,
          "gemini-4-neon-medium",
          200,
          800,
        ),
        // Step 3: exact 3600s old boundary (gap=1s from step 2) -> accepted
        makeResponse(
          3,
          freshnessNow - MAX_GAP_SECONDS,
          "gemini-4-neon-medium",
          200,
          800,
        ),
        // Step 4: fresh turn (gap=3600s from step 3, age=0s) -> accepted
        makeResponse(4, freshnessNow, "gemini-4-neon-medium", 200, 800),
        // Step 5: exact +300s future boundary -> accepted
        makeResponse(
          5,
          freshnessNow + MAX_FUTURE_SKEW_SECONDS,
          "gemini-4-neon-medium",
          200,
          800,
        ),
        // Step 6: +301s future -> future_observation (cursor still advances to step 6)
        makeResponse(
          6,
          freshnessNow + MAX_FUTURE_SKEW_SECONDS + 1,
          "gemini-4-neon-medium",
          200,
          800,
        ),
      ],
      settingsChangeSteps: [],
      bytesRead: 0,
    };
    const freshnessResult = evaluateTranscriptPairs(freshnessScan, {
      cursor: null,
      currentSettingsHash: settingsHashA,
      nowEpoch: freshnessNow,
    });
    assert.deepEqual(
      freshnessResult.evaluations.map((e) => [
        e.step_index,
        e.accepted,
        e.reason,
      ]),
      [
        [1, false, "first_turn"],
        [2, false, "stale_observation"],
        [3, true, null],
        [4, true, null],
        [5, true, null],
        [6, false, "future_observation"],
      ],
    );
    assert.equal(freshnessResult.observations.length, 3);
    assert.equal(freshnessResult.nextCursor?.last_step_index, 6);
    assert.equal(
      freshnessResult.nextCursor?.last_epoch,
      freshnessNow + MAX_FUTURE_SKEW_SECONDS + 1,
    );
    assert.equal(freshnessResult.nextCursor?.updated_epoch, freshnessNow);
  });

  it("normalizes and validates observations including effort stripping, gap_seconds=3600, and fail-fast rejections", () => {
    const normalized3600 = validateObservationInput(
      {
        model: "GEMINI-4-NEON-xhigh",
        route: "agy-cli",
        gap_seconds: 3600,
        cache_hit: true,
        read_ratio_band: "75_100",
      },
      "AS",
    );
    assert.deepEqual(normalized3600, {
      model: "gemini-4-neon",
      region: "APAC",
      route: "agy-cli",
      read_ratio_band: "75_100",
      gap_seconds: 3600,
      gap_minute: 59,
      cache_hit: true,
    });

    const normalizedZero = validateObservationInput(
      {
        model: "gemini-helium-low",
        route: "custom-runner",
        gap_seconds: 0,
        cache_hit: false,
        read_ratio_band: "0",
      },
      "NA",
    );
    assert.equal(normalizedZero.gap_minute, 0);
    assert.equal(normalizedZero.region, "NAM");

    // Unknown extra key rejected
    assert.throws(
      () =>
        validateObservationInput(
          {
            model: "gemini-4-neon",
            route: "agy-cli",
            gap_seconds: 60,
            cache_hit: true,
            read_ratio_band: "75_100",
            prompt: "secret",
          },
          "AS",
        ),
      ValidationError,
    );

    // Arbitrary valid model names accepted (format-based validation, single effort strip)
    assert.equal(normalizeBaseModel("gpt-5"), "gpt-5");
    assert.equal(
      normalizeBaseModel("  Claude-Opus-4.5-high "),
      "claude-opus-4.5",
    );
    assert.equal(normalizeBaseModel("model-a-high-medium"), "model-a-high");
    assert.equal(normalizeBaseModel("ab"), "ab");
    assert.equal(normalizeBaseModel("a".repeat(64)), "a".repeat(64));

    // Invalid model formats rejected
    for (const badModel of [
      "",
      "a",
      "a".repeat(65),
      "-bad",
      "bad-",
      "model/1",
      "model name",
      "-high",
      "a-low",
    ]) {
      assert.throws(() => normalizeBaseModel(badModel), ValidationError);
    }

    // Unknown keys rejected in POST top-level, JSON query, and GET search params
    assert.throws(
      () =>
        validateObservationRequestBody(
          {
            observation: {
              model: "gpt-5",
              route: "agy-cli",
              gap_seconds: 60,
              cache_hit: true,
              read_ratio_band: "75_100",
            },
            extra: 1,
          },
          "EU",
        ),
      ValidationError,
    );
    assert.throws(
      () =>
        validateWeatherQueryFromJson({
          resolution_minutes: 5,
          unknown_key: "x",
        }),
      ValidationError,
    );
    assert.throws(
      () =>
        validateWeatherQueryFromSearchParams(
          new URLSearchParams({ resolution: "5", extra: "1" }),
        ),
      ValidationError,
    );

    // Fail-fast on invalid EMBERCLINE_MIN_SERIES_SAMPLES
    assert.equal(parseMinSeriesSamples(undefined), MIN_PUBLIC_SERIES_SAMPLES);
    assert.equal(parseMinSeriesSamples("5"), 5);
    for (const badEnv of ["", "0", "-1", "1.5", "abc", " 3"]) {
      assert.throws(() => parseMinSeriesSamples(badEnv));
    }

    // Inconsistent cache_hit vs read_ratio_band rejected (both directions)
    assert.throws(
      () =>
        validateObservationInput(
          {
            model: "gemini-4-neon",
            route: "agy-cli",
            gap_seconds: 60,
            cache_hit: true,
            read_ratio_band: "25_50",
          },
          "AS",
        ),
      ValidationError,
    );
    assert.throws(
      () =>
        validateObservationInput(
          {
            model: "gemini-4-neon",
            route: "agy-cli",
            gap_seconds: 60,
            cache_hit: false,
            read_ratio_band: "50_75",
          },
          "AS",
        ),
      ValidationError,
    );
  });

  it("runs end-to-end from transcript pairs through normalization, 60-minute ring wrap, and 1m/2m/5m/10m heatmap aggregation", () => {
    const baseEpoch = 1_760_100_000;
    const settingsHash = "stable-hash";

    // Stage 1: Produce observations via client/filter.mjs
    // Earlier half: 3 samples at gap=60s (1 hit, 2 misses -> 1/3)
    // Recent half: 3 samples at gap=60s (2 hits, 1 miss -> 2/3) + 1 sample at gap=3600s (hit, recent-only)
    const earlierScan = {
      responses: [
        makeResponse(1, baseEpoch, "gemini-4-neon-medium", 1000, 0),
        // hit (75_100)
        makeResponse(2, baseEpoch + 60, "gemini-4-neon-medium", 200, 800),
        // miss (50% exact -> 25_50)
        makeResponse(3, baseEpoch + 120, "gemini-4-neon-medium", 500, 500),
        // miss (1_25)
        makeResponse(4, baseEpoch + 180, "gemini-4-neon-medium", 900, 100),
      ],
      settingsChangeSteps: [],
      bytesRead: 0,
    };
    const earlierExtracted = evaluateTranscriptPairs(earlierScan, {
      cursor: null,
      currentSettingsHash: settingsHash,
      nowEpoch: baseEpoch + 200,
    });
    assert.equal(earlierExtracted.observations.length, 3);

    const recentScanPart1 = {
      responses: [
        makeResponse(1, baseEpoch + 10_000, "gemini-4-neon-medium", 1000, 0),
        // hit (501/1000 -> 50_75)
        makeResponse(2, baseEpoch + 10_060, "gemini-4-neon-medium", 499, 501),
        // hit (75_100)
        makeResponse(3, baseEpoch + 10_120, "gemini-4-neon-medium", 100, 900),
        // miss (0)
        makeResponse(4, baseEpoch + 10_180, "gemini-4-neon-medium", 1000, 0),
      ],
      settingsChangeSteps: [],
      bytesRead: 0,
    };
    const recentExtractedPart1 = evaluateTranscriptPairs(recentScanPart1, {
      cursor: null,
      currentSettingsHash: settingsHash,
      nowEpoch: baseEpoch + 10_200,
    });
    assert.equal(recentExtractedPart1.observations.length, 3);

    const recentScanPart2 = {
      responses: [
        // hit at exact 3600s -> gap_minute=59 (recent-only)
        makeResponse(5, baseEpoch + 13_780, "gemini-4-neon-medium", 100, 900),
      ],
      settingsChangeSteps: [],
      bytesRead: 0,
    };
    const recentExtractedPart2 = evaluateTranscriptPairs(recentScanPart2, {
      cursor: recentExtractedPart1.nextCursor,
      currentSettingsHash: settingsHash,
      nowEpoch: baseEpoch + 13_800,
    });
    assert.equal(recentExtractedPart2.observations.length, 1);
    const recentObservations = [
      ...recentExtractedPart1.observations,
      ...recentExtractedPart2.observations,
    ];
    assert.equal(recentObservations.length, 4);

    // Stage 2 + Stage 3: Normalize and ingest into 60-minute ring buffer
    const slots = createEmptyRingSlots();
    const currentMinute = 30_000_000;
    const nowMs = currentMinute * 60_000;
    // Earlier half boundary: [currentMinute - 59, currentMinute - 30]
    const earlierMinute = currentMinute - 40;
    // Recent half boundary: [currentMinute - 29, currentMinute]
    const recentMinute = currentMinute - 5;

    // Stale observations that must NOT appear in snapshot:
    // (a) exactly 60 minutes ago -> same slot index as currentMinute, overwritten on wrap
    const staleWrapObs = validateObservationInput(
      {
        model: "gemini-4-carbon",
        route: "agy-cli",
        gap_seconds: 120,
        cache_hit: true,
        read_ratio_band: "75_100",
      },
      "EU",
    );
    const wrapSlot = recordRingObservation(
      slots,
      staleWrapObs,
      currentMinute - RING_SLOT_COUNT,
    );
    // (b) 61 minutes ago -> outside effectiveMinMinute even without slot collision
    const staleOldObs = validateObservationInput(
      {
        model: "gemini-helium",
        route: "agy-cli",
        gap_seconds: 120,
        cache_hit: false,
        read_ratio_band: "0",
      },
      "NA",
    );
    recordRingObservation(slots, staleOldObs, currentMinute - 61);

    // Record earlier half observations from Stage 1 (APAC, agy-cli)
    for (const rawObs of earlierExtracted.observations) {
      const normalized = validateObservationInput(rawObs, "AS");
      recordRingObservation(slots, normalized, earlierMinute);
    }

    // Record recent half observations from Stage 1 (APAC, agy-cli)
    for (const rawObs of recentObservations) {
      const normalized = validateObservationInput(rawObs, "AS");
      recordRingObservation(slots, normalized, recentMinute);
    }

    // Add a second route in the SAME model + region (APAC, custom-harness) at currentMinute
    // This also overwrites wrapSlot (currentMinute % 60 === (currentMinute - 60) % 60)
    const secondRouteObs = validateObservationInput(
      {
        model: "gemini-4-neon-high",
        route: "custom-harness",
        gap_seconds: 120, // gap_minute = 2
        cache_hit: true,
        read_ratio_band: "75_100",
      },
      "OC", // OC also maps to APAC
    );
    const currentSlot = recordRingObservation(
      slots,
      secondRouteObs,
      currentMinute,
    );
    assert.equal(currentSlot, wrapSlot);

    const snapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(undefined),
      nowMs,
      { minSeriesSamples: 1 },
    );

    // POST { observation, query } snapshot and GET /api/v1/weather snapshot must share identical schema and output
    const getDefaultSnapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromSearchParams(new URLSearchParams()),
      nowMs,
      { minSeriesSamples: 1 },
    );
    assert.deepEqual(snapshot, getDefaultSnapshot);

    const postFilteredQuery = validateWeatherQueryFromJson({
      resolution_minutes: 5,
      window_minutes: 30,
      model: "gemini-4-neon-medium",
      region: "APAC",
      route: "agy-cli",
    });
    const getFilteredQuery = validateWeatherQueryFromSearchParams(
      new URLSearchParams({
        resolution: "5",
        window: "30",
        model: "gemini-4-neon-medium",
        region: "APAC",
        route: "agy-cli",
      }),
    );
    assert.deepEqual(postFilteredQuery, getFilteredQuery);
    const postFilteredSnapshot = buildWeatherSnapshot(
      slots,
      postFilteredQuery,
      nowMs,
      { minSeriesSamples: 1 },
    );
    const getFilteredSnapshot = buildWeatherSnapshot(
      slots,
      getFilteredQuery,
      nowMs,
      { minSeriesSamples: 1 },
    );
    assert.deepEqual(postFilteredSnapshot, getFilteredSnapshot);
    assert.deepEqual(Object.keys(postFilteredSnapshot), Object.keys(snapshot));

    // Default minSeriesSamples=3 hides unestablished 1-sample route ("custom-harness") consistently
    const publicSnapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(undefined),
      nowMs,
    );
    assert.deepEqual(publicSnapshot.available_models, ["gemini-4-neon"]);
    assert.deepEqual(publicSnapshot.available_routes, ["agy-cli"]);
    assert.deepEqual(publicSnapshot.available_regions, ["APAC"]);
    assert.equal(publicSnapshot.series.length, 1);
    assert.equal(publicSnapshot.total_samples, 7);
    assert.equal(
      publicSnapshot.total_samples,
      publicSnapshot.series.reduce((sum, s) => sum + s.total_samples, 0),
    );

    // Verify single-pass scan (at most 60 slot reads) in buildWeatherSnapshot
    let slotIndexReads = 0;
    const countedSlots = new Proxy(slots, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          slotIndexReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    buildWeatherSnapshot(
      countedSlots,
      validateWeatherQueryFromJson(undefined),
      nowMs,
    );
    assert.ok(
      slotIndexReads <= RING_SLOT_COUNT,
      `Expected <= ${RING_SLOT_COUNT} slot reads, got ${slotIndexReads}`,
    );

    // Stale observations from T-60 (wrapped) and T-61 (expired) must be absent
    assert.deepEqual(snapshot.available_models, ["gemini-4-neon"]);
    assert.deepEqual(snapshot.available_regions, ["APAC"]);
    assert.deepEqual(snapshot.available_routes, ["agy-cli", "custom-harness"]);
    // Total: 3 earlier + 4 recent + 1 second-route = 8
    assert.equal(snapshot.total_samples, 8);
    // Overall hits: 1 earlier + 3 recent + 1 second-route = 5 -> 5/8 = 0.625
    assert.equal(snapshot.overall_hit_rate, 0.625);
    // Overall earlier: 1/3, overall recent: 4/5 = 0.8 -> delta = 0.8 - 1/3 = 0.466666... -> round4 = 0.4667
    assert.equal(snapshot.overall_trend_delta, 0.4667);

    // Check agy-cli series buckets in snapshot
    const agySeries = snapshot.series.find((s) => s.route === "agy-cli");
    assert.ok(agySeries);
    assert.equal(agySeries.total_samples, 7);

    // Bucket gap_minute=1 (60..120s): earlier 1/3, recent 2/3 -> hit_rate=0.5, trend_delta=round4(1/3)=0.3333
    const bucket1 = agySeries.buckets.find((b) => b.gap_min_seconds === 60);
    assert.ok(bucket1);
    assert.equal(bucket1.hits, 3);
    assert.equal(bucket1.total, 6);
    assert.equal(bucket1.earlier_hits, 1);
    assert.equal(bucket1.earlier_total, 3);
    assert.equal(bucket1.recent_hits, 2);
    assert.equal(bucket1.recent_total, 3);
    assert.equal(bucket1.hit_rate, 0.5);
    assert.equal(bucket1.trend_delta, 0.3333);

    // Bucket gap_minute=59 (3540..3600s): recent-only (earlier_total=0) -> trend_delta=null
    const bucket59 = agySeries.buckets.find((b) => b.gap_min_seconds === 3540);
    assert.ok(bucket59);
    assert.equal(bucket59.gap_max_seconds, 3600);
    assert.equal(bucket59.hits, 1);
    assert.equal(bucket59.total, 1);
    assert.equal(bucket59.earlier_total, 0);
    assert.equal(bucket59.recent_total, 1);
    assert.equal(bucket59.hit_rate, 1);
    assert.equal(bucket59.trend_delta, null);

    // Stage 4: Pass snapshot directly into web/src/heatmap.ts for 1m / 2m / 5m / 10m
    const expectedSlots: Array<[1 | 2 | 5 | 10, number]> = [
      [1, 60],
      [2, 30],
      [5, 12],
      [10, 6],
    ];

    for (const [res, expectedCellCount] of expectedSlots) {
      const heatmap = aggregateModelHeatmaps(snapshot, res);
      assert.equal(heatmap.totalSamples, 8);
      assert.equal(heatmap.resolutionMinutes, res);
      assert.equal(heatmap.slotCount, expectedCellCount);
      assert.equal(heatmap.models.length, 1);

      const modelRow = heatmap.models[0];
      assert.ok(modelRow);
      assert.equal(modelRow.model, "gemini-4-neon");
      assert.equal(modelRow.totalSamples, 8);
      // Fixed 4 region rows in canonical order
      assert.deepEqual(
        modelRow.regions.map((r) => r.region),
        ["APAC", "NAM", "EUR", "OTHER"],
      );

      const apac = modelRow.regions[0];
      assert.ok(apac);
      assert.equal(apac.totalSamples, 8); // agy-cli (7) + custom-harness (1) merged
      assert.equal(apac.cells.length, expectedCellCount);

      // Empty regions stay at 0 samples with null rates
      for (const emptyRegion of modelRow.regions.slice(1)) {
        assert.equal(emptyRegion.totalSamples, 0);
        assert.equal(emptyRegion.cells.length, expectedCellCount);
        assert.ok(
          emptyRegion.cells.every(
            (c) => c.total === 0 && c.hitRate === null && c.trendDelta === null,
          ),
        );
      }
    }

    // Detailed cell verification at 1m resolution:
    // cell[1] (1..2m): agy-cli earlier 1/3, recent 2/3 -> trendDelta = (2/3 - 1/3) * 100 = +33.3333...pt
    // cell[2] (2..3m): custom-harness recent 1/1 (earlier 0) -> trendDelta = null
    // cell[59] (59..60m): agy-cli recent 1/1 (earlier 0) -> trendDelta = null
    const hm1 = aggregateModelHeatmaps(snapshot, 1);
    const apac1 = hm1.models[0]?.regions[0];
    assert.ok(apac1);
    assert.equal(apac1.cells[1]?.hits, 3);
    assert.equal(apac1.cells[1]?.total, 6);
    assert.equal(apac1.cells[1]?.hitRate, 0.5);
    assert.ok(
      apac1.cells[1]?.trendDelta !== null &&
        Math.abs(apac1.cells[1].trendDelta - 100 / 3) < 1e-9,
    );
    assert.equal(apac1.cells[2]?.hits, 1);
    assert.equal(apac1.cells[2]?.total, 1);
    assert.equal(apac1.cells[2]?.hitRate, 1);
    assert.equal(apac1.cells[2]?.trendDelta, null);
    assert.equal(apac1.cells[59]?.hits, 1);
    assert.equal(apac1.cells[59]?.total, 1);
    assert.equal(apac1.cells[59]?.trendDelta, null);

    // Detailed cell verification at 5m resolution:
    // cell[0] (0..5m) merges gap_minute=1 (agy-cli: earlier 1/3, recent 2/3) + gap_minute=2 (custom-harness: recent 1/1)
    // -> total hits=4, total=7, earlier=1/3, recent=3/4 -> trendDelta = (0.75 - 1/3) * 100 = +41.6666...pt
    // cell[11] (55..60m) contains gap_minute=59 (recent 1/1, earlier 0) -> trendDelta = null
    const hm5 = aggregateModelHeatmaps(snapshot, 5);
    const apac5 = hm5.models[0]?.regions[0];
    assert.ok(apac5);
    assert.equal(apac5.cells[0]?.hits, 4);
    assert.equal(apac5.cells[0]?.total, 7);
    assert.ok(
      apac5.cells[0]?.hitRate !== null &&
        Math.abs(apac5.cells[0].hitRate - 4 / 7) < 1e-9,
    );
    assert.ok(
      apac5.cells[0]?.trendDelta !== null &&
        Math.abs(apac5.cells[0].trendDelta - (0.75 - 1 / 3) * 100) < 1e-9,
    );
    assert.equal(apac5.cells[11]?.hits, 1);
    assert.equal(apac5.cells[11]?.total, 1);
    assert.equal(apac5.cells[11]?.trendDelta, null);
  });

  it("enforces single edge cache, client rate limits, CORS/413/400, cardinality protection, DO alarm flush, corruption recovery, and JSON 500", async () => {
    resetEdgeCircuitBreakerMemory();

    // --- Helper: in-memory MockEdgeCache with TTL & corruption injection ---
    interface CachedEntry {
      body: string;
      status: number;
      headers: Array<[string, string]>;
      expiresAtMs: number;
    }
    let clockMs = 1_760_200_020_000; // aligned to minute boundary + 20s
    const cacheStore = new Map<string, CachedEntry>();
    const mockCache = {
      async match(request: RequestInfo | URL): Promise<Response | undefined> {
        const key =
          typeof request === "string"
            ? request
            : request instanceof URL
              ? request.toString()
              : request.url;
        const entry = cacheStore.get(key);
        if (!entry) return undefined;
        if (clockMs >= entry.expiresAtMs) {
          cacheStore.delete(key);
          return undefined;
        }
        return new Response(entry.body, {
          status: entry.status,
          headers: entry.headers,
        });
      },
      async put(request: RequestInfo | URL, response: Response): Promise<void> {
        const key =
          typeof request === "string"
            ? request
            : request instanceof URL
              ? request.toString()
              : request.url;
        const cc = response.headers.get("Cache-Control") ?? "";
        const maxAgeMatch = /max-age=(\d+)/.exec(cc);
        const ttlSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 60;
        const body = await response.text();
        const headers: Array<[string, string]> = [];
        response.headers.forEach((v, k) => {
          headers.push([k, v]);
        });
        cacheStore.set(key, {
          body,
          status: response.status,
          headers,
          expiresAtMs: clockMs + ttlSec * 1000,
        });
      },
      async delete(request: RequestInfo | URL): Promise<boolean> {
        const key =
          typeof request === "string"
            ? request
            : request instanceof URL
              ? request.toString()
              : request.url;
        return cacheStore.delete(key);
      },
    } as unknown as Cache;

    // --- Helper: in-memory MockSqlStorage & DurableObjectState ---
    interface StoredRingRow {
      slot: number;
      minute_epoch: number;
      payload: string;
    }
    interface StoredCircuitRow {
      utc_day: string;
      daily_count: number;
      utc_month: string;
      monthly_count: number;
      tripped_until_ms: number;
    }
    function createMockDoState(options?: { throwOnSql?: boolean }) {
      const ringRows = new Map<number, StoredRingRow>();
      let circuitRow: StoredCircuitRow | null = null;
      let alarmAtMs: number | null = null;

      const sql = {
        exec(query: string, ...bindings: unknown[]) {
          if (options?.throwOnSql) {
            throw new Error("simulated sqlite failure");
          }
          const q = query.trim();
          if (q.startsWith("CREATE TABLE")) {
            return { toArray: () => [] };
          }
          if (
            q.startsWith("SELECT slot, minute_epoch, payload FROM ring_slots")
          ) {
            return {
              toArray: () => Array.from(ringRows.values()),
            };
          }
          if (q.startsWith("SELECT utc_day, daily_count")) {
            return {
              toArray: () => (circuitRow ? [circuitRow] : []),
            };
          }
          if (q.startsWith("INSERT OR REPLACE INTO ring_slots")) {
            const slot = Number(bindings[0]);
            ringRows.set(slot, {
              slot,
              minute_epoch: Number(bindings[1]),
              payload: String(bindings[2]),
            });
            return { toArray: () => [] };
          }
          if (q.startsWith("DELETE FROM ring_slots WHERE slot = ?")) {
            ringRows.delete(Number(bindings[0]));
            return { toArray: () => [] };
          }
          if (q.startsWith("INSERT OR REPLACE INTO circuit_state")) {
            circuitRow = {
              utc_day: String(bindings[0]),
              daily_count: Number(bindings[1]),
              utc_month: String(bindings[2]),
              monthly_count: Number(bindings[3]),
              tripped_until_ms: Number(bindings[4]),
            };
            return { toArray: () => [] };
          }
          throw new Error(`Unexpected SQL in mock: ${q}`);
        },
      };

      const state = {
        id: { toString: () => "global-test-do" },
        storage: {
          sql,
          async getAlarm(): Promise<number | null> {
            return alarmAtMs;
          },
          async setAlarm(scheduledTime: number | Date): Promise<void> {
            alarmAtMs =
              typeof scheduledTime === "number"
                ? scheduledTime
                : scheduledTime.getTime();
          },
        },
      } as unknown as DurableObjectState;

      return {
        state,
        ringRows,
        getCircuitRow: () => circuitRow,
        getAlarmAtMs: () => alarmAtMs,
        clearAlarm: () => {
          alarmAtMs = null;
        },
      };
    }

    function createEnvForDo(doInstance: EmberclineWeatherDO) {
      let doFetchCount = 0;
      const env: Env = {
        WEATHER_DO: {
          idFromName: (name: string) =>
            ({ toString: () => name }) as DurableObjectId,
          get: () =>
            ({
              fetch: (input: RequestInfo | URL, init?: RequestInit) => {
                doFetchCount += 1;
                const req =
                  input instanceof Request
                    ? input
                    : new Request(input.toString(), init);
                return doInstance.fetch(req);
              },
            }) as unknown as DurableObjectStub,
        } as unknown as DurableObjectNamespace,
      };
      return {
        env,
        getDoFetchCount: () => doFetchCount,
      };
    }

    // 1. Cardinality limits: established (>=3) protected, unestablished (<3) evicted, full established -> 429
    {
      const slots = createEmptyRingSlots();
      const m = 30_100_000;
      const establishedModelA = validateObservationInput(
        {
          model: "model-est-a",
          route: "route-est",
          gap_seconds: 60,
          cache_hit: true,
          read_ratio_band: "75_100",
        },
        "AS",
      );
      const establishedModelB = validateObservationInput(
        {
          model: "model-est-b",
          route: "route-est",
          gap_seconds: 60,
          cache_hit: true,
          read_ratio_band: "75_100",
        },
        "AS",
      );
      const transientModel = validateObservationInput(
        {
          model: "model-transient",
          route: "route-est",
          gap_seconds: 60,
          cache_hit: false,
          read_ratio_band: "0",
        },
        "EU",
      );
      const replacementModel = validateObservationInput(
        {
          model: "model-new",
          route: "route-est",
          gap_seconds: 60,
          cache_hit: true,
          read_ratio_band: "75_100",
        },
        "NA",
      );

      for (let i = 0; i < 3; i += 1) {
        recordRingObservation(slots, establishedModelA, m, {
          maxActiveModels: 3,
          minSeriesSamples: 3,
        });
        recordRingObservation(slots, establishedModelB, m, {
          maxActiveModels: 3,
          minSeriesSamples: 3,
        });
      }
      // 1 sample unestablished model fills the 3rd slot
      recordRingObservation(slots, transientModel, m, {
        maxActiveModels: 3,
        minSeriesSamples: 3,
      });

      // Unestablished model is hidden from public snapshot (including its EU region)
      const hiddenSnap = buildWeatherSnapshot(
        slots,
        validateWeatherQueryFromJson(undefined),
        m * 60_000,
      );
      assert.deepEqual(hiddenSnap.available_models, [
        "model-est-a",
        "model-est-b",
      ]);
      assert.deepEqual(hiddenSnap.available_regions, ["APAC"]);
      assert.equal(hiddenSnap.total_samples, 6);
      assert.equal(
        hiddenSnap.total_samples,
        hiddenSnap.series.reduce((sum, s) => sum + s.total_samples, 0),
      );

      // New model evicts transientModel (1 sample), keeping establishedModelA & B intact
      recordRingObservation(slots, replacementModel, m, {
        maxActiveModels: 3,
        minSeriesSamples: 3,
      });
      const afterEvict = buildWeatherSnapshot(
        slots,
        validateWeatherQueryFromJson(undefined),
        m * 60_000,
        { minSeriesSamples: 1 },
      );
      assert.deepEqual(afterEvict.available_models, [
        "model-est-a",
        "model-est-b",
        "model-new",
      ]);

      // Promote model-new to established (3 samples), then 4th new model must fail with CardinalityLimitError
      recordRingObservation(slots, replacementModel, m, {
        maxActiveModels: 3,
        minSeriesSamples: 3,
      });
      recordRingObservation(slots, replacementModel, m, {
        maxActiveModels: 3,
        minSeriesSamples: 3,
      });
      assert.throws(
        () =>
          recordRingObservation(
            slots,
            validateObservationInput(
              {
                model: "model-overflow",
                route: "route-est",
                gap_seconds: 60,
                cache_hit: true,
                read_ratio_band: "75_100",
              },
              "AS",
            ),
            m,
            { maxActiveModels: 3, minSeriesSamples: 3 },
          ),
        CardinalityLimitError,
      );
    }

    // 2. Worker + DO end-to-end: OPTIONS/CORS, 413, 400 unknown keys, single edge cache, alarm flush, rate limit
    const mockStorage = createMockDoState();
    const doInstance = new EmberclineWeatherDO(mockStorage.state, undefined, {
      dailyRequestCap: 1000,
      monthlyRequestCap: 10000,
      now: () => clockMs,
    });
    const { env, getDoFetchCount } = createEnvForDo(doInstance);
    const rateLimiter = new ClientRateLimiter();
    const worker = createWorkerHandler({
      now: () => clockMs,
      getCache: () => mockCache,
      rateLimiter,
    });

    // OPTIONS preflight on all 3 /api/v1/* endpoints -> 204 + CORS, 0 DO calls
    for (const path of [
      "/api/v1/health",
      "/api/v1/observations",
      "/api/v1/weather",
    ]) {
      const optRes = await worker.fetch(
        new Request(`https://embercline.test${path}`, { method: "OPTIONS" }),
        env,
      );
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get("Access-Control-Allow-Origin"), "*");
      assert.equal(
        optRes.headers.get("Access-Control-Allow-Methods"),
        "GET, POST, OPTIONS",
      );
      assert.equal(
        optRes.headers.get("Access-Control-Allow-Headers"),
        "Content-Type, Accept",
      );
      assert.equal(optRes.headers.get("Access-Control-Max-Age"), "86400");
    }
    assert.equal(getDoFetchCount(), 0);

    // Health + 404 + 405 all carry Access-Control-Allow-Origin: *
    const healthRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/health"),
      env,
    );
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("Access-Control-Allow-Origin"), "*");

    const unknownApiRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/nope"),
      env,
    );
    assert.equal(unknownApiRes.status, 404);
    assert.equal(unknownApiRes.headers.get("Access-Control-Allow-Origin"), "*");

    const badMethodRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", { method: "POST" }),
      env,
    );
    assert.equal(badMethodRes.status, 405);
    assert.equal(badMethodRes.headers.get("Access-Control-Allow-Origin"), "*");

    // 413 Payload Too Large (> 4096 bytes) via Content-Length and via actual body, 0 DO calls
    const oversizedBody = JSON.stringify({
      observation: {
        model: "gpt-5",
        route: "agy-cli",
        gap_seconds: 60,
        cache_hit: true,
        read_ratio_band: "75_100",
      },
      padding: "x".repeat(MAX_POST_BODY_BYTES + 100),
    });
    const res413Header = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(MAX_POST_BODY_BYTES + 1),
        },
        body: "{}",
      }),
      env,
    );
    assert.equal(res413Header.status, 413);
    assert.equal(res413Header.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(
      ((await res413Header.json()) as { error: string }).error,
      "payload_too_large",
    );

    const res413Actual = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: oversizedBody,
      }),
      env,
    );
    assert.equal(res413Actual.status, 413);
    assert.equal(res413Actual.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(getDoFetchCount(), 0);

    // 400 unknown keys on POST top-level, POST query, and GET search params -> 0 DO calls
    const res400Top = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          observation: {
            model: "gpt-5",
            route: "agy-cli",
            gap_seconds: 60,
            cache_hit: true,
            read_ratio_band: "75_100",
          },
          extra_top: true,
        }),
      }),
      env,
    );
    assert.equal(res400Top.status, 400);
    assert.equal(res400Top.headers.get("Access-Control-Allow-Origin"), "*");

    const res400Get = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather?unknown=1"),
      env,
    );
    assert.equal(res400Get.status, 400);
    assert.equal(res400Get.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(getDoFetchCount(), 0);

    // Seed 3 observations for gpt-5/agy-cli + 3 for claude-opus-4/custom-cli within the SAME minute
    // First POST flushes immediately; subsequent POSTs in the same minute schedule DO alarm (nowMs + 15s)
    const postObs = async (
      model: string,
      route: string,
      gapSeconds: number,
      hit: boolean,
    ) => {
      const req = new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.1",
        },
        body: JSON.stringify({
          observation: {
            model,
            route,
            gap_seconds: gapSeconds,
            cache_hit: hit,
            read_ratio_band: hit ? "75_100" : "0",
          },
        }),
      });
      Object.defineProperty(req, "cf", { value: { continent: "AS" } });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
      return res.json();
    };

    await postObs("gpt-5-high", "agy-cli", 60, true);
    assert.equal(mockStorage.getAlarmAtMs(), null); // first write flushed immediately
    await postObs("gpt-5-high", "agy-cli", 60, true);
    const scheduledAlarm = mockStorage.getAlarmAtMs();
    assert.equal(scheduledAlarm, clockMs + ALARM_FLUSH_DELAY_MS);
    await postObs("gpt-5-high", "agy-cli", 120, false);
    await postObs("claude-opus-4-medium", "custom-cli", 60, true);
    await postObs("claude-opus-4-medium", "custom-cli", 60, true);
    await postObs("claude-opus-4-medium", "custom-cli", 60, false);
    // Single unestablished model (1 sample) must NOT appear in GET /api/v1/weather
    await postObs("one-off-model", "agy-cli", 60, true);
    assert.equal(getDoFetchCount(), 7);

    // Trigger DO alarm() and verify a brand-new DO booted from the same SQLite recovers all 7 observations
    await doInstance.alarm();
    mockStorage.clearAlarm();
    const restoredDo = new EmberclineWeatherDO(mockStorage.state, undefined, {
      dailyRequestCap: 1000,
      monthlyRequestCap: 10000,
      now: () => clockMs,
    });
    const restoredRingRes = await restoredDo.fetch(
      new Request("https://do.internal/internal/ring"),
    );
    assert.equal(restoredRingRes.status, 200);
    const restoredRing = (await restoredRingRes.json()) as {
      generated_at_ms: number;
      slots: Array<{
        minuteEpoch: number;
        counts: Record<string, [number, number]>;
      }>;
    };
    const restoredTotal = restoredRing.slots.reduce(
      (sum, s) =>
        sum +
        Object.values(s.counts).reduce((inner, pair) => inner + pair[1], 0),
      0,
    );
    assert.equal(restoredTotal, 7);

    // Single edge cache test: first GET misses cache (DO +1), next GETs with DIFFERENT model/route/resolution hit cache (DO +0)
    const doCallsBeforeWeather = getDoFetchCount();
    const getAllRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", {
        headers: { "CF-Connecting-IP": "198.51.100.2" },
      }),
      env,
    );
    assert.equal(getAllRes.status, 200);
    assert.equal(getAllRes.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(
      getAllRes.headers.get("Cache-Control"),
      "public, max-age=20, s-maxage=20",
    );
    assert.equal(getDoFetchCount(), doCallsBeforeWeather + 1);
    const allSnap = (await getAllRes.json()) as WeatherSnapshot;
    assert.deepEqual(allSnap.available_models, ["claude-opus-4", "gpt-5"]);
    assert.deepEqual(allSnap.available_routes, ["agy-cli", "custom-cli"]);
    assert.equal(allSnap.total_samples, 6);

    // Different model & route queries within 20s TTL -> 0 additional DO calls
    clockMs += 5_000;
    const getGptRes = await worker.fetch(
      new Request(
        "https://embercline.test/api/v1/weather?model=gpt-5-low&route=agy-cli&resolution=5",
        {
          headers: { "CF-Connecting-IP": "198.51.100.2" },
        },
      ),
      env,
    );
    assert.equal(getGptRes.status, 200);
    const gptSnap = (await getGptRes.json()) as WeatherSnapshot;
    assert.equal(gptSnap.filters.model, "gpt-5");
    assert.equal(gptSnap.filters.route, "agy-cli");
    assert.equal(gptSnap.total_samples, 3);
    assert.equal(gptSnap.series.length, 1);

    const getClaudeRes = await worker.fetch(
      new Request(
        "https://embercline.test/api/v1/weather?model=claude-opus-4&window=30",
        {
          headers: { "CF-Connecting-IP": "198.51.100.2" },
        },
      ),
      env,
    );
    assert.equal(getClaudeRes.status, 200);
    const claudeSnap = (await getClaudeRes.json()) as WeatherSnapshot;
    assert.equal(claudeSnap.filters.model, "claude-opus-4");
    assert.equal(claudeSnap.total_samples, 3);
    assert.equal(getDoFetchCount(), doCallsBeforeWeather + 1); // 0 additional DO calls!

    // Corrupt ring cache JSON -> cache.delete + refetch from DO (+1)
    cacheStore.set(RING_EDGE_CACHE_URL, {
      body: "{corrupted-json",
      status: 200,
      headers: [["Content-Type", "application/json"]],
      expiresAtMs: clockMs + 20_000,
    });
    const afterCorruptRingRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather?model=gpt-5", {
        headers: { "CF-Connecting-IP": "198.51.100.2" },
      }),
      env,
    );
    assert.equal(afterCorruptRingRes.status, 200);
    assert.equal(getDoFetchCount(), doCallsBeforeWeather + 2);

    // Corrupt circuit breaker sentinel JSON -> cache.delete + non-tripped continuation
    cacheStore.set("https://embercline.internal/__circuit_breaker_sentinel", {
      body: "{broken-sentinel",
      status: 200,
      headers: [["Content-Type", "application/json"]],
      expiresAtMs: clockMs + 60_000,
    });
    const sentinelCheck = await checkEdgeCircuitBreaker(clockMs, mockCache);
    assert.equal(sentinelCheck, null);
    assert.equal(
      cacheStore.has("https://embercline.internal/__circuit_breaker_sentinel"),
      false,
    );

    // 3. Client rate limit: 120 GET / 60s -> 121st returns 429 + Retry-After + CORS Expose-Headers with 0 DO calls
    const rlClientIp = "203.0.113.55";
    const doCallsBeforeRl = getDoFetchCount();
    for (let i = 0; i < GET_WEATHER_LIMIT; i += 1) {
      const r = await worker.fetch(
        new Request("https://embercline.test/api/v1/weather", {
          headers: { "CF-Connecting-IP": rlClientIp },
        }),
        env,
      );
      assert.equal(r.status, 200);
    }
    const rlBlockedRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", {
        headers: { "CF-Connecting-IP": rlClientIp },
      }),
      env,
    );
    assert.equal(rlBlockedRes.status, 429);
    assert.equal(rlBlockedRes.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(
      rlBlockedRes.headers.get("Access-Control-Expose-Headers"),
      "Retry-After",
    );
    assert.equal(rlBlockedRes.headers.get("Cache-Control"), "no-store");
    const retryAfterHeader = Number(rlBlockedRes.headers.get("Retry-After"));
    assert.ok(Number.isInteger(retryAfterHeader) && retryAfterHeader >= 1);
    const rlBody = (await rlBlockedRes.json()) as {
      error: string;
      retry_after_seconds: number;
    };
    assert.equal(rlBody.error, "rate_limit_exceeded");
    assert.equal(rlBody.retry_after_seconds, retryAfterHeader);
    // Rate-limited requests never touched DO
    assert.equal(getDoFetchCount(), doCallsBeforeRl);

    // Verify POST rate limit constant & ClientRateLimiter maxEntries pruning bound (4096 default)
    assert.equal(POST_OBSERVATIONS_LIMIT, 60);
    assert.equal(MAX_RATE_LIMIT_ENTRIES, 4096);
    const boundedLimiter = new ClientRateLimiter({ maxEntries: 4 });
    for (let i = 0; i < 10; i += 1) {
      await boundedLimiter.check(
        "post:observations",
        `198.51.100.${i}`,
        60,
        clockMs,
      );
    }
    assert.ok(boundedLimiter.size <= 4);

    // 4. Corrupt SQLite ring_slots row recovery: corrupt row deleted, valid row survives
    const corruptSlotIdx =
      (((Math.floor(clockMs / 60_000) + 1) % RING_SLOT_COUNT) +
        RING_SLOT_COUNT) %
      RING_SLOT_COUNT;
    mockStorage.ringRows.set(corruptSlotIdx, {
      slot: corruptSlotIdx,
      minute_epoch: Math.floor(clockMs / 60_000),
      payload: "{not-valid-json",
    });
    const recoveredDo = new EmberclineWeatherDO(mockStorage.state, undefined, {
      dailyRequestCap: 1000,
      monthlyRequestCap: 10000,
      now: () => clockMs,
    });
    const recoveredRes = await recoveredDo.fetch(
      new Request("https://do.internal/internal/ring"),
    );
    assert.equal(recoveredRes.status, 200);
    assert.equal(mockStorage.ringRows.has(corruptSlotIdx), false);

    // 5. Uncaught exceptions in both DO and Worker return JSON 500 + Cache-Control: no-store + CORS
    const failingStorage = createMockDoState({ throwOnSql: true });
    const failingDo = new EmberclineWeatherDO(failingStorage.state, undefined, {
      now: () => clockMs,
    });
    const do500 = await failingDo.fetch(
      new Request("https://do.internal/internal/ring"),
    );
    assert.equal(do500.status, 500);
    assert.equal(do500.headers.get("Cache-Control"), "no-store");
    assert.equal(do500.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await do500.json(), {
      error: "internal_error",
      message: "Internal server error",
    });

    // Worker 500 when WEATHER_DO binding is missing
    const worker500 = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", {
        headers: { "CF-Connecting-IP": "203.0.113.99" },
      }),
      { EMBERCLINE_MIN_SERIES_SAMPLES: "0" },
    );
    assert.equal(worker500.status, 500);
    assert.equal(worker500.headers.get("Cache-Control"), "no-store");
    assert.equal(worker500.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await worker500.json(), {
      error: "internal_error",
      message: "Internal server error",
    });
  });

  it("persists client cursor only after HTTP 2xx, retries unsent observations, and keeps --hook always exit 0 with {}", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "embercline-client-test-"));
    const hookScript = join(process.cwd(), "client", "embercline-hook.mjs");
    const convId = "11111111-2222-3333-4444-555555555555";
    const transcriptDir = join(
      tmpRoot,
      ".gemini",
      "antigravity-cli",
      "brain",
      convId,
      ".system_generated",
      "logs",
    );
    mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = join(transcriptDir, "transcript.jsonl");
    const statePath = join(tmpRoot, "state.json");
    const nowSec = Math.floor(Date.now() / 1000);
    const iso = (sec: number) => new Date(sec * 1000).toISOString();
    writeFileSync(
      transcriptPath,
      `${[
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: iso(nowSec - 180),
          model: "gpt-5-high",
          input_tokens: 1000,
          cache_read_tokens: 0,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 2,
          created_at: iso(nowSec - 120),
          model: "gpt-5-high",
          input_tokens: 200,
          cache_read_tokens: 800,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 3,
          created_at: iso(nowSec - 60),
          model: "gpt-5-high",
          input_tokens: 100,
          cache_read_tokens: 900,
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const receivedBodies: Array<Record<string, unknown>> = [];
    let failOnPostNumber = 2;
    let postCounter = 0;

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        postCounter += 1;
        if (postCounter === failOnPostNumber) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "service_unavailable" }));
          return;
        }
        receivedBodies.push(
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >,
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        AGY_HOME_DIR: tmpRoot,
        EMBERCLINE_STATE_FILE: statePath,
        EMBERCLINE_CONFIG_FILE: join(tmpRoot, "missing-config.json"),
      };
      delete baseEnv.EMBERCLINE_URL;

      const runHookCli = (
        cliArgs: string[],
        options: { env: NodeJS.ProcessEnv; input?: string },
      ) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>(
          (resolve, reject) => {
            const child = spawn(process.execPath, [hookScript, ...cliArgs], {
              env: options.env,
              stdio: ["pipe", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (d) => {
              stdout += d;
            });
            child.stderr.on("data", (d) => {
              stderr += d;
            });
            child.on("error", reject);
            child.on("close", (status) => {
              resolve({ status, stdout, stderr });
            });
            if (options.input !== undefined) {
              child.stdin.end(options.input);
            } else {
              child.stdin.end();
            }
          },
        );

      // 1. First --send: obs1 (step 2) -> 200, obs2 (step 3) -> 503 => cursor stops at step 2
      const send1 = await runHookCli(
        ["--send", "--transcript", transcriptPath, "--url", baseUrl],
        { env: baseEnv },
      );
      assert.equal(send1.status, 0);
      assert.equal(receivedBodies.length, 1);
      const stateAfter1 = JSON.parse(readFileSync(statePath, "utf8")) as {
        conversations: Record<string, { last_step_index: number }>;
      };
      assert.equal(stateAfter1.conversations[convId]?.last_step_index, 2);

      // 2. Second --send: server recovers -> only obs2 (step 3) is resent, cursor advances to step 3
      failOnPostNumber = -1;
      const send2 = await runHookCli(
        ["--send", "--transcript", transcriptPath, "--url", baseUrl],
        { env: baseEnv },
      );
      assert.equal(send2.status, 0);
      assert.equal(receivedBodies.length, 2);
      const stateAfter2 = JSON.parse(readFileSync(statePath, "utf8")) as {
        conversations: Record<string, { last_step_index: number }>;
      };
      assert.equal(stateAfter2.conversations[convId]?.last_step_index, 3);

      // 3. --hook always emits {}\n and exits 0 under missing config, corrupt config, and invalid stdin
      const hookMissingCfg = await runHookCli(["--hook"], {
        env: baseEnv,
        input: "{}",
      });
      assert.equal(hookMissingCfg.status, 0);
      assert.equal(hookMissingCfg.stdout, "{}\n");
      assert.equal(hookMissingCfg.stderr, "");

      const corruptCfgPath = join(tmpRoot, "corrupt-config.json");
      writeFileSync(corruptCfgPath, "{not-json", "utf8");
      const hookCorruptCfg = await runHookCli(["--hook"], {
        env: { ...baseEnv, EMBERCLINE_CONFIG_FILE: corruptCfgPath },
        input: "{}",
      });
      assert.equal(hookCorruptCfg.status, 0);
      assert.equal(hookCorruptCfg.stdout, "{}\n");
      assert.equal(hookCorruptCfg.stderr, "");

      const validCfgPath = join(tmpRoot, "valid-config.json");
      writeFileSync(validCfgPath, JSON.stringify({ url: baseUrl }), "utf8");
      const hookBadStdin = await runHookCli(["--hook"], {
        env: { ...baseEnv, EMBERCLINE_CONFIG_FILE: validCfgPath },
        input: "not-valid-json",
      });
      assert.equal(hookBadStdin.status, 0);
      assert.equal(hookBadStdin.stdout, "{}\n");
      assert.equal(hookBadStdin.stderr, "");

      // 4. Invalid query args & --settings-hash outside --dry-run fail fast without creating state
      const freshState = join(tmpRoot, "untouched-state.json");
      const badQuery = await runHookCli(
        ["--read-only", "--model", "bad/model", "--url", baseUrl],
        { env: { ...baseEnv, EMBERCLINE_STATE_FILE: freshState } },
      );
      assert.notEqual(badQuery.status, 0);
      assert.equal(existsSync(freshState), false);

      const badSettingsHash = await runHookCli(
        ["--read-only", "--settings-hash", "abc", "--url", baseUrl],
        { env: { ...baseEnv, EMBERCLINE_STATE_FILE: freshState } },
      );
      assert.notEqual(badSettingsHash.status, 0);
      assert.equal(existsSync(freshState), false);
    } finally {
      server.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
