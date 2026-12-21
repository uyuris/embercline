import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import {
  acquireStateLock,
  buildRecordObservation,
  fetchWeatherSnapshot,
  LOCK_STALE_TTL_MS,
  MAX_STDIN_BYTES,
  parseArgs,
  postRecordObservation,
  probeAndCleanStaleLock,
  releaseStateLock,
  runDefaultMode,
  runMain,
  runSend,
} from "../client/embercline-hook.mjs";
import {
  BASE_MODEL_RE as CLIENT_BASE_MODEL_RE,
  EFFORT_SUFFIX_RE as CLIENT_EFFORT_SUFFIX_RE,
  ROUTE_RE as CLIENT_ROUTE_RE,
  classifyReadRatioBand,
  normalizeBaseModel as clientNormalizeBaseModel,
  evaluateTranscriptPairs,
  isLoopbackHost,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_GAP_SECONDS,
  normalizeEndpointUrl,
  scanTranscriptTail,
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
  DEFAULT_ROUTE,
  EFFORT_SUFFIX_RE,
  MAX_BATCH_OBSERVATIONS,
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
  InvalidClientIpError,
  MAX_RATE_LIMIT_ENTRIES,
  normalizeClientIp,
  POST_OBSERVATIONS_LIMIT,
} from "../src/rate-limit.ts";
import {
  buildWeatherSnapshot,
  createEmptyRingSlots,
  MIN_PUBLIC_SERIES_SAMPLES,
  parseMinSeriesSamples,
  RING_SLOT_COUNT,
  recordRingObservation,
} from "../src/ring-aggregator.ts";
import type {
  Env,
  ObservationResponse,
  WeatherSnapshot,
} from "../src/types.ts";
import {
  ALARM_FLUSH_DELAY_MS,
  DAILY_WRITE_CAP,
  EmberclineWeatherDO,
  MONTHLY_WRITE_CAP,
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
    assert.equal(MIN_PUBLIC_SERIES_SAMPLES, 1);
    assert.equal(parseMinSeriesSamples(undefined), 1);
    assert.equal(parseMinSeriesSamples("5"), 5);
    for (const badEnv of ["", "0", "-1", "1.5", "abc", " 3"]) {
      assert.throws(() => parseMinSeriesSamples(badEnv));
    }

    // Minimal 3-field boolean form (route defaults to "custom", read_ratio_band inferred)
    const minHit = validateObservationInput(
      { model: "gpt-5-high", gap_seconds: 90, cache_hit: true },
      "EU",
    );
    assert.deepEqual(minHit, {
      model: "gpt-5",
      region: "EUR",
      route: DEFAULT_ROUTE,
      read_ratio_band: "75_100",
      gap_seconds: 90,
      gap_minute: 1,
      cache_hit: true,
    });
    const minMiss = validateObservationInput(
      { model: "gpt-5", gap_seconds: 30, cache_hit: false },
      "AS",
    );
    assert.equal(minMiss.route, "custom");
    assert.equal(minMiss.read_ratio_band, "0");

    // Raw token form: 50% exact is miss ("25_50"), >50% is hit ("50_75"), boundaries verified
    const rawExact50 = validateObservationInput(
      {
        model: "gpt-5",
        gap_seconds: 60,
        input_tokens: 500,
        cache_read_tokens: 500,
      },
      "AS",
    );
    assert.equal(rawExact50.cache_hit, false);
    assert.equal(rawExact50.read_ratio_band, "25_50");
    assert.equal(rawExact50.route, "custom");

    const rawAbove50 = validateObservationInput(
      {
        model: "gpt-5",
        route: "sdk-a",
        gap_seconds: 60,
        input_tokens: 499,
        cache_read_tokens: 501,
      },
      "NA",
    );
    assert.equal(rawAbove50.cache_hit, true);
    assert.equal(rawAbove50.read_ratio_band, "50_75");
    assert.equal(rawAbove50.route, "sdk-a");

    // Raw token form with matching explicit cache_hit/read_ratio_band passes; mismatch fails
    const rawWithMatching = validateObservationInput(
      {
        model: "gpt-5",
        gap_seconds: 60,
        input_tokens: 250,
        cache_read_tokens: 750,
        cache_hit: true,
        read_ratio_band: "75_100",
      },
      "AS",
    );
    assert.equal(rawWithMatching.cache_hit, true);
    assert.equal(rawWithMatching.read_ratio_band, "75_100");

    for (const badRaw of [
      { model: "gpt-5", gap_seconds: 60, input_tokens: 100 },
      { model: "gpt-5", gap_seconds: 60, cache_read_tokens: 100 },
      {
        model: "gpt-5",
        gap_seconds: 60,
        input_tokens: 0,
        cache_read_tokens: 0,
      },
      {
        model: "gpt-5",
        gap_seconds: 60,
        input_tokens: -1,
        cache_read_tokens: 100,
      },
      {
        model: "gpt-5",
        gap_seconds: 60,
        input_tokens: 100.5,
        cache_read_tokens: 100,
      },
      {
        model: "gpt-5",
        gap_seconds: 60,
        input_tokens: 500,
        cache_read_tokens: 500,
        cache_hit: true,
      },
      {
        model: "gpt-5",
        gap_seconds: 60,
        input_tokens: 500,
        cache_read_tokens: 500,
        read_ratio_band: "50_75",
      },
      { model: "gpt-5", gap_seconds: 60 },
    ]) {
      assert.throws(
        () => validateObservationInput(badRaw, "AS"),
        ValidationError,
      );
    }

    // Batch / single exclusivity and bounds (1..64)
    assert.equal(MAX_BATCH_OBSERVATIONS, 64);
    assert.throws(
      () => validateObservationRequestBody({}, "AS"),
      ValidationError,
    );
    assert.throws(
      () =>
        validateObservationRequestBody(
          {
            observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
            observations: [
              { model: "gpt-5", gap_seconds: 60, cache_hit: true },
            ],
          },
          "AS",
        ),
      ValidationError,
    );
    assert.throws(
      () => validateObservationRequestBody({ observations: [] }, "AS"),
      ValidationError,
    );
    assert.throws(
      () =>
        validateObservationRequestBody(
          {
            observations: Array.from({ length: 65 }, () => ({
              model: "gpt-5",
              gap_seconds: 60,
              cache_hit: true,
            })),
          },
          "AS",
        ),
      ValidationError,
    );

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

    // Default MIN_PUBLIC_SERIES_SAMPLES=1 includes 1-sample route ("custom-harness") immediately,
    // while explicit minSeriesSamples=3 override hides unestablished <3 route consistently.
    const defaultPublicSnapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(undefined),
      nowMs,
    );
    assert.deepEqual(defaultPublicSnapshot, snapshot);

    const threshold3Snapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(undefined),
      nowMs,
      { minSeriesSamples: 3 },
    );
    assert.deepEqual(threshold3Snapshot.available_models, ["gemini-4-neon"]);
    assert.deepEqual(threshold3Snapshot.available_routes, ["agy-cli"]);
    assert.deepEqual(threshold3Snapshot.available_regions, ["APAC"]);
    assert.equal(threshold3Snapshot.series.length, 1);
    assert.equal(threshold3Snapshot.total_samples, 7);
    assert.equal(
      threshold3Snapshot.total_samples,
      threshold3Snapshot.series.reduce((sum, s) => sum + s.total_samples, 0),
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

    // 1. LFU eviction for MAX_ACTIVE_MODELS, MAX_ACTIVE_ROUTES, and MAX_KEYS_PER_SLOT (zero lockout)
    {
      const slots = createEmptyRingSlots();
      const m = 30_100_000;
      const makeObs = (model: string, route: string, gapSeconds = 60) =>
        validateObservationInput(
          { model, route, gap_seconds: gapSeconds, cache_hit: true },
          "AS",
        );

      // Model LFU: model-a (4 samples at m), model-b (3 samples at m-2), model-c (3 samples at m-5), model-d (3 samples at m-5)
      // At maxActiveModels=3: seed a (4), b (3 at m-2), c (3 at m-5) -> adding d evicts c (tie on 3 samples, older lastMinute m-5)
      for (let i = 0; i < 4; i += 1) {
        recordRingObservation(slots, makeObs("model-a", "route-a"), m, {
          maxActiveModels: 3,
        });
      }
      for (let i = 0; i < 3; i += 1) {
        recordRingObservation(slots, makeObs("model-b", "route-a"), m - 2, {
          maxActiveModels: 3,
        });
        recordRingObservation(slots, makeObs("model-c", "route-a"), m - 5, {
          maxActiveModels: 3,
        });
      }
      recordRingObservation(slots, makeObs("model-d", "route-a"), m, {
        maxActiveModels: 3,
      });
      const afterModelEvict = buildWeatherSnapshot(
        slots,
        validateWeatherQueryFromJson(undefined),
        m * 60_000,
      );
      assert.deepEqual(afterModelEvict.available_models, [
        "model-a",
        "model-b",
        "model-d",
      ]);

      // Tie-break by lexicographical order when both total and lastMinute match
      const tieSlots = createEmptyRingSlots();
      recordRingObservation(tieSlots, makeObs("model-z", "route-a"), m, {
        maxActiveModels: 2,
      });
      recordRingObservation(tieSlots, makeObs("model-a", "route-a"), m, {
        maxActiveModels: 2,
      });
      recordRingObservation(tieSlots, makeObs("model-m", "route-a"), m, {
        maxActiveModels: 2,
      });
      const afterLexEvict = buildWeatherSnapshot(
        tieSlots,
        validateWeatherQueryFromJson(undefined),
        m * 60_000,
      );
      assert.deepEqual(afterLexEvict.available_models, ["model-m", "model-z"]);

      // Route LFU eviction when MAX_ACTIVE_ROUTES is full
      const routeSlots = createEmptyRingSlots();
      for (let i = 0; i < 3; i += 1) {
        recordRingObservation(routeSlots, makeObs("model-a", "route-hot"), m, {
          maxActiveRoutes: 2,
        });
      }
      recordRingObservation(
        routeSlots,
        makeObs("model-a", "route-cold"),
        m - 1,
        { maxActiveRoutes: 2 },
      );
      recordRingObservation(routeSlots, makeObs("model-a", "route-new"), m, {
        maxActiveRoutes: 2,
      });
      const afterRouteEvict = buildWeatherSnapshot(
        routeSlots,
        validateWeatherQueryFromJson(undefined),
        m * 60_000,
      );
      assert.deepEqual(afterRouteEvict.available_routes, [
        "route-hot",
        "route-new",
      ]);

      // Slot key LFU eviction when MAX_KEYS_PER_SLOT is full
      const keySlots = createEmptyRingSlots();
      // Key gap=60 has 3 samples across m-1 and m; key gap=120 has 1 sample at m
      recordRingObservation(
        keySlots,
        makeObs("model-a", "route-a", 60),
        m - 1,
        {
          maxKeysPerSlot: 2,
        },
      );
      recordRingObservation(
        keySlots,
        makeObs("model-a", "route-a", 60),
        m - 1,
        {
          maxKeysPerSlot: 2,
        },
      );
      recordRingObservation(keySlots, makeObs("model-a", "route-a", 60), m, {
        maxKeysPerSlot: 2,
      });
      recordRingObservation(keySlots, makeObs("model-a", "route-a", 120), m, {
        maxKeysPerSlot: 2,
      });
      // 3rd key in same slot evicts gap=120 (total 1) and keeps gap=60 (total 3)
      const mutatedSlotIdx = recordRingObservation(
        keySlots,
        makeObs("model-a", "route-a", 180),
        m,
        { maxKeysPerSlot: 2 },
      );
      const slotCounts = keySlots[mutatedSlotIdx]?.counts ?? {};
      assert.equal(Object.keys(slotCounts).length, 2);
      assert.ok("model-a|APAC|route-a|1" in slotCounts);
      assert.ok("model-a|APAC|route-a|3" in slotCounts);
      assert.ok(!("model-a|APAC|route-a|2" in slotCounts));
    }

    // 2. Worker + DO end-to-end: security headers, browser POST blocking, CORS, batch/minimal/raw POST,
    //    413 (16 KiB), 415, 403, single edge cache, alarm flush, IPv6 /64 rate limit, write-only circuit breaker
    assert.equal(MAX_POST_BODY_BYTES, 16384);
    assert.equal(POST_OBSERVATIONS_LIMIT, 40);
    assert.equal(DAILY_WRITE_CAP, 450_000);
    assert.equal(MONTHLY_WRITE_CAP, 13_500_000);

    const assertSecurityHeaders = (res: Response) => {
      assert.equal(
        res.headers.get("Content-Security-Policy"),
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(res.headers.get("X-Frame-Options"), "DENY");
      assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
    };

    const mockStorage = createMockDoState();
    const doInstance = new EmberclineWeatherDO(mockStorage.state, undefined, {
      dailyWriteCap: 1000,
      monthlyWriteCap: 10000,
      now: () => clockMs,
    });
    const { env, getDoFetchCount } = createEnvForDo(doInstance);
    const rateLimiter = new ClientRateLimiter();
    const worker = createWorkerHandler({
      now: () => clockMs,
      getCache: () => mockCache,
      rateLimiter,
    });

    // OPTIONS preflight on all 3 /api/v1/* endpoints -> 204 + read-only CORS + security headers, 0 DO calls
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
        "GET, HEAD, OPTIONS",
      );
      assert.equal(
        optRes.headers.get("Access-Control-Allow-Headers"),
        "Content-Type, Accept",
      );
      assert.equal(optRes.headers.get("Access-Control-Max-Age"), "86400");
      assertSecurityHeaders(optRes);
    }
    assert.equal(getDoFetchCount(), 0);

    // Health + 404 + 405 all carry read CORS + security headers
    const healthRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/health"),
      env,
    );
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("Access-Control-Allow-Origin"), "*");
    assertSecurityHeaders(healthRes);

    const unknownApiRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/nope"),
      env,
    );
    assert.equal(unknownApiRes.status, 404);
    assert.equal(unknownApiRes.headers.get("Access-Control-Allow-Origin"), "*");
    assertSecurityHeaders(unknownApiRes);

    const badMethodRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", { method: "POST" }),
      env,
    );
    assert.equal(badMethodRes.status, 405);
    assert.equal(badMethodRes.headers.get("Access-Control-Allow-Origin"), "*");
    assertSecurityHeaders(badMethodRes);

    // 415 Unsupported Media Type on missing or non-JSON Content-Type; no ACAO on POST
    const res415Missing = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        body: JSON.stringify({
          observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
        }),
      }),
      env,
    );
    assert.equal(res415Missing.status, 415);
    assert.equal(
      res415Missing.headers.get("Access-Control-Allow-Origin"),
      null,
    );
    assertSecurityHeaders(res415Missing);
    assert.equal(
      ((await res415Missing.json()) as { error: string }).error,
      "unsupported_media_type",
    );

    const res415Text = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: "{}",
      }),
      env,
    );
    assert.equal(res415Text.status, 415);
    assert.equal(res415Text.headers.get("Access-Control-Allow-Origin"), null);
    assertSecurityHeaders(res415Text);

    // 403 Forbidden on browser Origin or cross-site/same-site Sec-Fetch-Site; no ACAO
    const res403Origin = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({
          observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
        }),
      }),
      env,
    );
    assert.equal(res403Origin.status, 403);
    assert.equal(res403Origin.headers.get("Access-Control-Allow-Origin"), null);
    assertSecurityHeaders(res403Origin);
    assert.equal(
      ((await res403Origin.json()) as { error: string }).error,
      "forbidden",
    );

    const res403CrossSite = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({
          observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
        }),
      }),
      env,
    );
    assert.equal(res403CrossSite.status, 403);
    assert.equal(
      res403CrossSite.headers.get("Access-Control-Allow-Origin"),
      null,
    );
    assertSecurityHeaders(res403CrossSite);

    // 413 Payload Too Large (> 16384 bytes) via Content-Length and via actual body, 0 DO calls, no ACAO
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
    assert.equal(res413Header.headers.get("Access-Control-Allow-Origin"), null);
    assertSecurityHeaders(res413Header);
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
    assert.equal(res413Actual.headers.get("Access-Control-Allow-Origin"), null);
    assertSecurityHeaders(res413Actual);
    assert.equal(getDoFetchCount(), 0);

    // 400 unknown keys on POST top-level, batch atomic rejection, and GET search params -> 0 DO calls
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
    assert.equal(res400Top.headers.get("Access-Control-Allow-Origin"), null);
    assertSecurityHeaders(res400Top);

    const res400BatchPartial = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          observations: [
            { model: "gpt-5", gap_seconds: 60, cache_hit: true },
            { model: "bad/model", gap_seconds: 60, cache_hit: true },
          ],
        }),
      }),
      env,
    );
    assert.equal(res400BatchPartial.status, 400);
    assert.equal(getDoFetchCount(), 0);

    const res400Get = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather?unknown=1"),
      env,
    );
    assert.equal(res400Get.status, 400);
    assert.equal(res400Get.headers.get("Access-Control-Allow-Origin"), "*");
    assertSecurityHeaders(res400Get);
    assert.equal(getDoFetchCount(), 0);

    // Seed observations using minimal 3-field, raw tokens, batch, and with/without query
    // First POST flushes immediately; subsequent POSTs in the same minute schedule DO alarm (nowMs + 15s)
    const postPayload = async (
      payload: Record<string, unknown>,
      headers?: Record<string, string>,
    ): Promise<ObservationResponse> => {
      const req = new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "CF-Connecting-IP": "198.51.100.1",
          ...headers,
        },
        body: JSON.stringify(payload),
      });
      Object.defineProperty(req, "cf", { value: { continent: "AS" } });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
      assertSecurityHeaders(res);
      return (await res.json()) as ObservationResponse;
    };

    // 1st POST: minimal 3-field without query -> lightweight response without snapshot key
    const minRes = await postPayload(
      {
        observation: { model: "gpt-5-high", gap_seconds: 60, cache_hit: true },
      },
      { "Sec-Fetch-Site": "none" },
    );
    assert.equal(minRes.accepted, true);
    assert.equal(minRes.accepted_count, 1);
    assert.equal(minRes.normalized_model, "gpt-5");
    assert.deepEqual(minRes.normalized_models, ["gpt-5"]);
    assert.equal(minRes.region, "APAC");
    assert.equal("snapshot" in minRes, false);
    assert.equal(mockStorage.getAlarmAtMs(), null); // first write flushed immediately

    // 2nd POST: batch of 5 observations (mix of raw tokens & explicit route) in 1 DO call, without query
    const batchRes = await postPayload({
      observations: [
        {
          model: "gpt-5-high",
          route: "agy-cli",
          gap_seconds: 60,
          input_tokens: 200,
          cache_read_tokens: 800,
        },
        {
          model: "gpt-5-high",
          route: "agy-cli",
          gap_seconds: 120,
          input_tokens: 500,
          cache_read_tokens: 500, // exact 50% -> miss
        },
        {
          model: "claude-opus-4-medium",
          route: "custom-cli",
          gap_seconds: 60,
          cache_hit: true,
        },
        {
          model: "claude-opus-4-medium",
          route: "custom-cli",
          gap_seconds: 60,
          input_tokens: 499,
          cache_read_tokens: 501, // >50% -> hit
        },
        {
          model: "claude-opus-4-medium",
          route: "custom-cli",
          gap_seconds: 60,
          cache_hit: false,
        },
      ],
    });
    assert.equal(batchRes.accepted, true);
    assert.equal(batchRes.accepted_count, 5);
    assert.equal(batchRes.normalized_model, "claude-opus-4");
    assert.deepEqual(batchRes.normalized_models, ["gpt-5", "claude-opus-4"]);
    assert.equal("snapshot" in batchRes, false);
    const scheduledAlarm = mockStorage.getAlarmAtMs();
    assert.equal(scheduledAlarm, clockMs + ALARM_FLUSH_DELAY_MS);

    // 3rd POST: single 1-sample model WITH query: {} -> returns snapshot including the 1-sample model immediately!
    const singleWithQuery = await postPayload({
      observation: {
        model: "one-off-model",
        route: "agy-cli",
        gap_seconds: 60,
        cache_hit: true,
      },
      query: {},
    });
    assert.equal(singleWithQuery.accepted_count, 1);
    assert.ok(singleWithQuery.snapshot);
    assert.deepEqual(singleWithQuery.snapshot.available_models, [
      "claude-opus-4",
      "gpt-5",
      "one-off-model",
    ]);
    assert.deepEqual(singleWithQuery.snapshot.available_routes, [
      "agy-cli",
      "custom",
      "custom-cli",
    ]);
    assert.equal(singleWithQuery.snapshot.total_samples, 7);
    assert.equal(getDoFetchCount(), 3); // 3 POSTs (1 + 5 + 1 = 7 observations) -> only 3 DO calls!

    // Trigger DO alarm() and verify a brand-new DO booted from the same SQLite recovers all 7 observations
    await doInstance.alarm();
    mockStorage.clearAlarm();
    const restoredDo = new EmberclineWeatherDO(mockStorage.state, undefined, {
      dailyWriteCap: 1000,
      monthlyWriteCap: 10000,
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
    assertSecurityHeaders(getAllRes);
    assert.equal(
      getAllRes.headers.get("Cache-Control"),
      "public, max-age=20, s-maxage=20",
    );
    assert.equal(getDoFetchCount(), doCallsBeforeWeather + 1);
    const allSnap = (await getAllRes.json()) as WeatherSnapshot;
    assert.deepEqual(allSnap.available_models, [
      "claude-opus-4",
      "gpt-5",
      "one-off-model",
    ]);
    assert.deepEqual(allSnap.available_routes, [
      "agy-cli",
      "custom",
      "custom-cli",
    ]);
    assert.equal(allSnap.total_samples, 7);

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
    assert.equal(gptSnap.total_samples, 2);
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

    // 3. IPv6 /64 normalization & IPv4-mapped IPv6 separation + client rate limit
    assert.equal(
      normalizeClientIp("2001:db8:0:1::1"),
      "2001:0db8:0000:0001::/64",
    );
    assert.equal(
      normalizeClientIp("2001:0DB8:0000:0001:abcd:ef01:2345:6789"),
      "2001:0db8:0000:0001::/64",
    );
    assert.equal(
      normalizeClientIp("2001:db8:0:2::1"),
      "2001:0db8:0000:0002::/64",
    );
    assert.equal(normalizeClientIp("::ffff:198.51.100.10"), "198.51.100.10");
    assert.equal(normalizeClientIp("::ffff:c633:640a"), "198.51.100.10");
    assert.equal(normalizeClientIp("::ffff:198.51.100.11"), "198.51.100.11");
    for (const badIp of ["", "   ", "2001:db8::bad::1", "2001:db8:zzzz::1"]) {
      assert.throws(() => normalizeClientIp(badIp), InvalidClientIpError);
    }

    // Malformed IPv6 CF-Connecting-IP fails fast with 400 (0 DO calls, never silently bucketed)
    const malformedIpDoBefore = getDoFetchCount();
    const malformedPostRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "2001:db8::bad::1",
        },
        body: JSON.stringify({
          observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
        }),
      }),
      env,
    );
    assert.equal(malformedPostRes.status, 400);
    assert.equal(
      malformedPostRes.headers.get("Access-Control-Allow-Origin"),
      null,
    );
    assertSecurityHeaders(malformedPostRes);
    const malformedGetRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", {
        headers: { "CF-Connecting-IP": "2001:db8::bad::1" },
      }),
      env,
    );
    assert.equal(malformedGetRes.status, 400);
    assert.equal(
      malformedGetRes.headers.get("Access-Control-Allow-Origin"),
      "*",
    );
    assertSecurityHeaders(malformedGetRes);
    assert.equal(getDoFetchCount(), malformedIpDoBefore);

    // Rotating low 64 bits within same IPv6 /64 shares the POST_OBSERVATIONS_LIMIT (40) bucket
    const ipv6DoBefore = getDoFetchCount();
    for (let i = 0; i < POST_OBSERVATIONS_LIMIT; i += 1) {
      const r = await worker.fetch(
        new Request("https://embercline.test/api/v1/observations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": `2001:db8:abcd:0001::${(i + 1).toString(16)}`,
          },
          body: JSON.stringify({
            observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
          }),
        }),
        env,
      );
      assert.equal(r.status, 200);
    }
    const ipv6Blocked = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "2001:db8:abcd:0001:ffff:ffff:ffff:ffff",
        },
        body: JSON.stringify({
          observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
        }),
      }),
      env,
    );
    assert.equal(ipv6Blocked.status, 429);
    assert.equal(ipv6Blocked.headers.get("Access-Control-Allow-Origin"), null);
    assertSecurityHeaders(ipv6Blocked);
    assert.equal(getDoFetchCount(), ipv6DoBefore + POST_OBSERVATIONS_LIMIT);

    // Distinct IPv4-mapped IPv6 addresses do NOT collide in the same bucket
    for (let i = 0; i < POST_OBSERVATIONS_LIMIT; i += 1) {
      const r = await worker.fetch(
        new Request("https://embercline.test/api/v1/observations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "::ffff:198.51.100.77",
          },
          body: JSON.stringify({
            observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
          }),
        }),
        env,
      );
      assert.equal(r.status, 200);
    }
    const mappedSameBlocked = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "::ffff:c633:644d", // same IPv4 198.51.100.77 in hex
        },
        body: JSON.stringify({
          observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
        }),
      }),
      env,
    );
    assert.equal(mappedSameBlocked.status, 429);
    const mappedOtherAllowed = await worker.fetch(
      new Request("https://embercline.test/api/v1/observations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "::ffff:198.51.100.78",
        },
        body: JSON.stringify({
          observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
        }),
      }),
      env,
    );
    assert.equal(mappedOtherAllowed.status, 200);

    // 120 GET / 60s -> 121st returns 429 + Retry-After + CORS Expose-Headers with 0 DO calls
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
    assertSecurityHeaders(rlBlockedRes);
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

    // Verify ClientRateLimiter maxEntries pruning bound (4096 default)
    assert.equal(MAX_RATE_LIMIT_ENTRIES, 4096);
    const boundedLimiter = new ClientRateLimiter({ maxEntries: 4 });
    for (let i = 0; i < 10; i += 1) {
      await boundedLimiter.check(
        "post:observations",
        `198.51.100.${i}`,
        40,
        clockMs,
      );
    }
    assert.ok(boundedLimiter.size <= 4);

    // 3b. Write-only circuit breaker: trips POST -> 503 while GET /api/v1/weather stays 200 (cache hit & miss)
    {
      resetEdgeCircuitBreakerMemory();
      const cbCacheStore = new Map<string, CachedEntry>();
      const cbCache = {
        async match(request: RequestInfo | URL): Promise<Response | undefined> {
          const key =
            typeof request === "string"
              ? request
              : request instanceof URL
                ? request.toString()
                : request.url;
          const entry = cbCacheStore.get(key);
          if (!entry) return undefined;
          if (clockMs >= entry.expiresAtMs) {
            cbCacheStore.delete(key);
            return undefined;
          }
          return new Response(entry.body, {
            status: entry.status,
            headers: entry.headers,
          });
        },
        async put(
          request: RequestInfo | URL,
          response: Response,
        ): Promise<void> {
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
          cbCacheStore.set(key, {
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
          return cbCacheStore.delete(key);
        },
      } as unknown as Cache;

      const cbStorage = createMockDoState();
      const cbDo = new EmberclineWeatherDO(cbStorage.state, undefined, {
        dailyWriteCap: 1,
        monthlyWriteCap: 100,
        now: () => clockMs,
      });
      const { env: cbEnv, getDoFetchCount: getCbDoCount } =
        createEnvForDo(cbDo);
      const cbWorker = createWorkerHandler({
        now: () => clockMs,
        getCache: () => cbCache,
        rateLimiter: new ClientRateLimiter(),
      });

      // 1st POST succeeds (count = 1)
      const firstPost = await cbWorker.fetch(
        new Request("https://embercline.test/api/v1/observations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
          }),
        }),
        cbEnv,
      );
      assert.equal(firstPost.status, 200);

      // 2nd POST trips write circuit breaker (count = 2 > 1) -> 503
      const trippedPost = await cbWorker.fetch(
        new Request("https://embercline.test/api/v1/observations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
          }),
        }),
        cbEnv,
      );
      assert.equal(trippedPost.status, 503);
      assert.equal(
        trippedPost.headers.get("Access-Control-Allow-Origin"),
        null,
      );
      assertSecurityHeaders(trippedPost);
      assert.equal(
        ((await trippedPost.json()) as { error: string }).error,
        "circuit_breaker_open",
      );

      // 3rd POST is short-circuited at edge with 0 DO calls
      const doCountAfterTrip = getCbDoCount();
      const edgeBlockedPost = await cbWorker.fetch(
        new Request("https://embercline.test/api/v1/observations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
          }),
        }),
        cbEnv,
      );
      assert.equal(edgeBlockedPost.status, 503);
      assert.equal(getCbDoCount(), doCountAfterTrip);

      // GET /api/v1/weather on cache MISS still fetches DO /internal/ring and returns 200!
      const getMissDuringTrip = await cbWorker.fetch(
        new Request("https://embercline.test/api/v1/weather"),
        cbEnv,
      );
      assert.equal(getMissDuringTrip.status, 200);
      assert.equal(
        getMissDuringTrip.headers.get("Access-Control-Allow-Origin"),
        "*",
      );
      assertSecurityHeaders(getMissDuringTrip);
      const missSnap = (await getMissDuringTrip.json()) as WeatherSnapshot;
      assert.equal(missSnap.total_samples, 1);
      assert.equal(getCbDoCount(), doCountAfterTrip + 1);

      // GET /api/v1/weather on cache HIT also returns 200 with 0 DO calls!
      const getHitDuringTrip = await cbWorker.fetch(
        new Request("https://embercline.test/api/v1/weather"),
        cbEnv,
      );
      assert.equal(getHitDuringTrip.status, 200);
      assert.equal(getCbDoCount(), doCountAfterTrip + 1);

      resetEdgeCircuitBreakerMemory();
    }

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
      dailyWriteCap: 1000,
      monthlyWriteCap: 10000,
      now: () => clockMs,
    });
    const recoveredRes = await recoveredDo.fetch(
      new Request("https://do.internal/internal/ring"),
    );
    assert.equal(recoveredRes.status, 200);
    assert.equal(mockStorage.ringRows.has(corruptSlotIdx), false);

    // 5. Uncaught exceptions in both DO and Worker return JSON 500 + Cache-Control: no-store + security headers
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
    assertSecurityHeaders(worker500);
    assert.deepEqual(await worker500.json(), {
      error: "internal_error",
      message: "Internal server error",
    });
  });

  it("batches observations (max 64), commits cursors only after HTTP 2xx, supports --record/--detach, and hardens URL/lock/stdin/install.sh", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "embercline-client-test-"));
    const installScript = join(process.cwd(), "client", "install.sh");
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
    const stateDir = join(tmpRoot, "state-dir");
    const statePath = join(stateDir, "state.json");
    const nowSec = Math.floor(Date.now() / 1000);
    const iso = (sec: number) => new Date(sec * 1000).toISOString();

    // Build 67 PLANNER_RESPONSE rows -> step 1 (first_turn) + 66 accepted observations (steps 2..67)
    // Chunk 1 = 64 observations (steps 2..65), Chunk 2 = 2 observations (steps 66..67)
    const rows: string[] = [];
    for (let step = 1; step <= 67; step += 1) {
      rows.push(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: step,
          created_at: iso(nowSec - (70 - step) * 10),
          model: "gpt-5-high",
          input_tokens: step === 1 ? 1000 : 200,
          cache_read_tokens: step === 1 ? 0 : 800,
        }),
      );
    }
    writeFileSync(transcriptPath, `${rows.join("\n")}\n`, "utf8");

    const receivedRequests: Array<{
      method: string;
      url: string;
      body: Record<string, unknown> | null;
    }> = [];
    let failOnPostNumber = 2;
    let postCounter = 0;
    let redirectMode = false;

    const server = createServer((req, res) => {
      const reqUrl = req.url ?? "/";
      if (redirectMode) {
        res.writeHead(302, {
          location: "http://127.0.0.1:1/downgraded",
        });
        res.end();
        return;
      }
      if (req.method === "GET" && reqUrl === "/empty/filter.mjs") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end("");
        return;
      }
      if (req.method === "GET" && reqUrl === "/client/filter.mjs") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(readFileSync(join(process.cwd(), "client", "filter.mjs")));
        return;
      }
      if (req.method === "GET" && reqUrl === "/client/embercline-hook.mjs") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(
          readFileSync(join(process.cwd(), "client", "embercline-hook.mjs")),
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (req.method === "POST") {
          postCounter += 1;
          if (postCounter === failOnPostNumber) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "service_unavailable" }));
            return;
          }
          const parsedBody = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          ) as Record<string, unknown>;
          receivedRequests.push({
            method: req.method,
            url: reqUrl,
            body: parsedBody,
          });
          res.writeHead(200, { "content-type": "application/json" });
          const resp: Record<string, unknown> = {
            accepted: true,
            accepted_count: Array.isArray(parsedBody.observations)
              ? parsedBody.observations.length
              : 1,
          };
          if ("query" in parsedBody) {
            resp.snapshot = {
              generated_at: iso(nowSec),
              total_samples: 66,
              filters: parsedBody.query,
            };
          }
          res.end(JSON.stringify(resp));
          return;
        }
        receivedRequests.push({
          method: req.method ?? "GET",
          url: reqUrl,
          body: null,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ generated_at: iso(nowSec), total_samples: 0 }),
        );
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

      const runMainInProcess = async (
        cliArgs: string[],
        options: {
          envOverrides?: Record<string, string | undefined>;
          input?: string;
        } = {},
      ) => {
        const savedEnv = new Map<string, string | undefined>();
        for (const [key, val] of Object.entries(options.envOverrides ?? {})) {
          savedEnv.set(key, process.env[key]);
          if (val === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = val;
          }
        }
        const origStdoutWrite = process.stdout.write.bind(process.stdout);
        const origStderrWrite = process.stderr.write.bind(process.stderr);
        const origStdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
        let stdout = "";
        let stderr = "";
        let fakeStdin: Readable | null = null;
        process.stdout.write = ((chunk: string | Uint8Array) => {
          stdout +=
            typeof chunk === "string"
              ? chunk
              : Buffer.from(chunk).toString("utf8");
          return true;
        }) as typeof process.stdout.write;
        process.stderr.write = ((chunk: string | Uint8Array) => {
          stderr +=
            typeof chunk === "string"
              ? chunk
              : Buffer.from(chunk).toString("utf8");
          return true;
        }) as typeof process.stderr.write;
        if (options.input !== undefined) {
          fakeStdin = Readable.from([Buffer.from(options.input, "utf8")]);
          Object.defineProperty(process, "stdin", {
            value: fakeStdin,
            configurable: true,
          });
        }
        try {
          await runMain(cliArgs);
          return {
            stdout,
            stderr,
            stdinDestroyed: fakeStdin?.destroyed ?? false,
          };
        } finally {
          process.stdout.write = origStdoutWrite;
          process.stderr.write = origStderrWrite;
          if (origStdinDesc) {
            Object.defineProperty(process, "stdin", origStdinDesc);
          }
          for (const [key, val] of savedEnv.entries()) {
            if (val === undefined) {
              delete process.env[key];
            } else {
              process.env[key] = val;
            }
          }
        }
      };

      const savedAgyHome = process.env.AGY_HOME_DIR;
      const savedStateFile = process.env.EMBERCLINE_STATE_FILE;
      process.env.AGY_HOME_DIR = tmpRoot;
      process.env.EMBERCLINE_STATE_FILE = statePath;

      try {
        // 1. Batch --send: chunk 1 (64 obs) -> 200, chunk 2 (2 obs) -> 503 => cursor stops at step 65
        await runSend(transcriptPath, convId, baseUrl);
        assert.equal(receivedRequests.length, 1);
        const send1Body = receivedRequests[0]?.body;
        assert.ok(send1Body && Array.isArray(send1Body.observations));
        assert.equal(send1Body.observations.length, 64);
        assert.equal("query" in send1Body, false);
        const stateAfter1 = JSON.parse(readFileSync(statePath, "utf8")) as {
          conversations: Record<string, { last_step_index: number }>;
        };
        assert.equal(stateAfter1.conversations[convId]?.last_step_index, 65);
        // Verify 0700 state dir and 0600 state file permissions
        assert.equal(statSync(stateDir).mode & 0o777, 0o700);
        assert.equal(statSync(statePath).mode & 0o777, 0o600);

        // 2. Second --send: server recovers -> only chunk 2 (2 obs) resent, cursor advances to step 67
        failOnPostNumber = -1;
        await runSend(transcriptPath, convId, baseUrl);
        assert.equal(receivedRequests.length, 2);
        const send2Body = receivedRequests[1]?.body;
        assert.ok(send2Body && Array.isArray(send2Body.observations));
        assert.equal(send2Body.observations.length, 2);
        assert.equal("query" in send2Body, false);
        const stateAfter2 = JSON.parse(readFileSync(statePath, "utf8")) as {
          conversations: Record<string, { last_step_index: number }>;
        };
        assert.equal(stateAfter2.conversations[convId]?.last_step_index, 67);

        // 3. Default mode batching: chunk 1 (64 obs, no query) + final chunk 2 (2 obs, with query) -> returns snapshot
        const defaultStatePath = join(tmpRoot, "default-state", "state.json");
        process.env.EMBERCLINE_STATE_FILE = defaultStatePath;
        const reqCountBeforeDefault = receivedRequests.length;
        const defaultSnap = await runDefaultMode({
          endpointUrl: baseUrl,
          transcriptPath,
          conversationId: null,
          validatedQuery: validateWeatherQueryParams({ model: "gpt-5" }),
        });
        assert.equal(receivedRequests.length, reqCountBeforeDefault + 2);
        const defChunk1 = receivedRequests[reqCountBeforeDefault]?.body;
        const defChunk2 = receivedRequests[reqCountBeforeDefault + 1]?.body;
        assert.ok(defChunk1 && Array.isArray(defChunk1.observations));
        assert.ok(defChunk2 && Array.isArray(defChunk2.observations));
        assert.equal(defChunk1.observations.length, 64);
        assert.equal("query" in defChunk1, false);
        assert.equal(defChunk2.observations.length, 2);
        assert.deepEqual(defChunk2.query, { model: "gpt-5" });
        assert.equal(defaultSnap.total_samples, 66);
      } finally {
        if (savedAgyHome === undefined) {
          delete process.env.AGY_HOME_DIR;
        } else {
          process.env.AGY_HOME_DIR = savedAgyHome;
        }
        if (savedStateFile === undefined) {
          delete process.env.EMBERCLINE_STATE_FILE;
        } else {
          process.env.EMBERCLINE_STATE_FILE = savedStateFile;
        }
      }

      // 4. --record mode: --hit, --miss + --route, raw tokens, --detach, and fail-fast validation
      const recHitObs = buildRecordObservation(
        parseArgs([
          "--record",
          "--model",
          "GPT-5-high",
          "--gap",
          "120",
          "--hit",
        ]),
      );
      const recHitResp = await postRecordObservation(baseUrl, recHitObs);
      assert.equal(recHitResp.accepted, true);
      assert.deepEqual(receivedRequests[receivedRequests.length - 1]?.body, {
        observation: { model: "gpt-5", gap_seconds: 120, cache_hit: true },
      });

      const recMissObs = buildRecordObservation(
        parseArgs([
          "--record",
          "--model",
          "claude-opus-4",
          "--gap",
          "0",
          "--miss",
          "--route",
          "custom-cli",
        ]),
      );
      const recMissResp = await postRecordObservation(baseUrl, recMissObs);
      assert.equal(recMissResp.accepted, true);
      assert.deepEqual(receivedRequests[receivedRequests.length - 1]?.body, {
        observation: {
          model: "claude-opus-4",
          route: "custom-cli",
          gap_seconds: 0,
          cache_hit: false,
        },
      });

      const recTokensObs = buildRecordObservation(
        parseArgs([
          "--record",
          "--model",
          "gpt-5",
          "--gap",
          "3600",
          "--input-tokens",
          "500",
          "--cache-read-tokens",
          "500",
        ]),
      );
      const recTokensResp = await postRecordObservation(baseUrl, recTokensObs);
      assert.equal(recTokensResp.accepted, true);
      assert.deepEqual(receivedRequests[receivedRequests.length - 1]?.body, {
        observation: {
          model: "gpt-5",
          gap_seconds: 3600,
          input_tokens: 500,
          cache_read_tokens: 500,
        },
      });

      // --record --detach returns immediately and detached child delivers POST
      const beforeDetachCount = receivedRequests.length;
      const recDetach = await runMainInProcess(
        [
          "--record",
          "--model",
          "gpt-5",
          "--gap",
          "45",
          "--hit",
          "--route",
          "detached-runner",
          "--url",
          baseUrl,
          "--detach",
        ],
        {
          envOverrides: {
            AGY_HOME_DIR: tmpRoot,
            EMBERCLINE_STATE_FILE: statePath,
            EMBERCLINE_CONFIG_FILE: join(tmpRoot, "missing-config.json"),
            EMBERCLINE_URL: undefined,
          },
        },
      );
      assert.equal(recDetach.stdout, "");
      assert.equal(recDetach.stderr, "");
      const detachDeadline = Date.now() + 5000;
      while (
        receivedRequests.length <= beforeDetachCount &&
        Date.now() < detachDeadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(receivedRequests.length, beforeDetachCount + 1);
      assert.deepEqual(receivedRequests[receivedRequests.length - 1]?.body, {
        observation: {
          model: "gpt-5",
          route: "detached-runner",
          gap_seconds: 45,
          cache_hit: true,
        },
      });

      // --record fail-fast cases (validated in-process for speed, 0 HTTP requests)
      const countBeforeBadRecord = receivedRequests.length;
      const badRecordCases: string[][] = [
        ["--record", "--model", "gpt-5", "--gap", "60", "--hit", "--miss"],
        [
          "--record",
          "--model",
          "gpt-5",
          "--gap",
          "60",
          "--hit",
          "--input-tokens",
          "100",
          "--cache-read-tokens",
          "100",
        ],
        ["--record", "--model", "gpt-5", "--gap", "60"],
        [
          "--record",
          "--model",
          "gpt-5",
          "--gap",
          "60",
          "--input-tokens",
          "100",
        ],
        [
          "--record",
          "--model",
          "gpt-5",
          "--gap",
          "60",
          "--input-tokens",
          "0",
          "--cache-read-tokens",
          "0",
        ],
        ["--record", "--model", "bad/model", "--gap", "60", "--hit"],
        ["--record", "--model", "gpt-5", "--gap", "3601", "--hit"],
        [
          "--record",
          "--model",
          "gpt-5",
          "--gap",
          "60",
          "--hit",
          "--route",
          "BAD ROUTE",
        ],
        ["--record", "--model", "gpt-5", "--gap", "60", "--hit", "--unknown"],
        ["--record", "--read-only", "--model", "gpt-5", "--gap", "60", "--hit"],
        [
          "--record",
          "--model",
          "gpt-5",
          "--gap",
          "60",
          "--hit",
          "--miss",
          "--detach",
        ],
      ];
      for (const badArgs of badRecordCases) {
        assert.throws(
          () => buildRecordObservation(parseArgs(badArgs)),
          `Expected fail-fast for: ${badArgs.join(" ")}`,
        );
      }
      assert.equal(receivedRequests.length, countBeforeBadRecord);

      // 5. HTTPS mandatory + loopback HTTP only + redirect: "error"
      assert.equal(isLoopbackHost("127.0.0.1"), true);
      assert.equal(isLoopbackHost("localhost"), true);
      assert.equal(isLoopbackHost("[::1]"), true);
      assert.equal(isLoopbackHost("::1"), true);
      assert.equal(isLoopbackHost("embercline.uyuris.dev"), false);

      assert.equal(
        normalizeEndpointUrl("https://embercline.uyuris.dev/"),
        "https://embercline.uyuris.dev",
      );
      assert.equal(
        normalizeEndpointUrl("http://127.0.0.1:8787"),
        "http://127.0.0.1:8787",
      );
      assert.equal(
        normalizeEndpointUrl("http://localhost:8787"),
        "http://localhost:8787",
      );
      assert.equal(
        normalizeEndpointUrl("http://[::1]:8787"),
        "http://[::1]:8787",
      );
      for (const badUrl of [
        "http://embercline.uyuris.dev",
        "http://192.168.1.5:8787",
        "ftp://127.0.0.1:8787",
        "https://example.com",
      ]) {
        assert.throws(() => normalizeEndpointUrl(badUrl));
      }

      redirectMode = true;
      await assert.rejects(() => postRecordObservation(baseUrl, recHitObs));
      await assert.rejects(() => fetchWeatherSnapshot(baseUrl, {}));
      redirectMode = false;

      // 6. --hook always emits {}\n and exits 0 under missing config, corrupt config, invalid stdin, and >64 KiB stdin
      const validCfgPath = join(tmpRoot, "valid-config.json");
      writeFileSync(validCfgPath, JSON.stringify({ url: baseUrl }), "utf8");
      const corruptCfgPath = join(tmpRoot, "corrupt-config.json");
      writeFileSync(corruptCfgPath, "{not-json", "utf8");
      assert.equal(MAX_STDIN_BYTES, 65_536);
      const hugePayload = JSON.stringify({
        transcriptPath,
        pad: "x".repeat(MAX_STDIN_BYTES + 4096),
      });
      const hookBaseOverrides = {
        AGY_HOME_DIR: tmpRoot,
        EMBERCLINE_STATE_FILE: statePath,
        EMBERCLINE_CONFIG_FILE: join(tmpRoot, "missing-config.json"),
        EMBERCLINE_URL: undefined,
      };
      const hookMissingCfg = await runMainInProcess(["--hook"], {
        envOverrides: hookBaseOverrides,
        input: "{}",
      });
      const hookCorruptCfg = await runMainInProcess(["--hook"], {
        envOverrides: {
          ...hookBaseOverrides,
          EMBERCLINE_CONFIG_FILE: corruptCfgPath,
        },
        input: "{}",
      });
      const hookBadStdin = await runMainInProcess(["--hook"], {
        envOverrides: {
          ...hookBaseOverrides,
          EMBERCLINE_CONFIG_FILE: validCfgPath,
        },
        input: "not-valid-json",
      });
      const hookOversizeStdin = await runMainInProcess(["--hook"], {
        envOverrides: {
          ...hookBaseOverrides,
          EMBERCLINE_CONFIG_FILE: validCfgPath,
        },
        input: hugePayload,
      });
      for (const hr of [
        hookMissingCfg,
        hookCorruptCfg,
        hookBadStdin,
        hookOversizeStdin,
      ]) {
        assert.equal(hr.stdout, "{}\n");
        assert.equal(hr.stderr, "");
      }
      assert.equal(hookOversizeStdin.stdinDestroyed, true);

      // 7. Invalid query args & --settings-hash outside --dry-run fail fast without creating state
      const savedStateForCli = process.env.EMBERCLINE_STATE_FILE;
      const freshState = join(tmpRoot, "untouched-state.json");
      process.env.EMBERCLINE_STATE_FILE = freshState;
      try {
        await assert.rejects(() =>
          runMain(["--read-only", "--model", "bad/model", "--url", baseUrl]),
        );
        assert.equal(existsSync(freshState), false);
        await assert.rejects(() =>
          runMain(["--read-only", "--settings-hash", "abc", "--url", baseUrl]),
        );
        assert.equal(existsSync(freshState), false);
      } finally {
        if (savedStateForCli === undefined) {
          delete process.env.EMBERCLINE_STATE_FILE;
        } else {
          process.env.EMBERCLINE_STATE_FILE = savedStateForCli;
        }
      }

      // 8. Lock 60s TTL recovery (even with alive PID) and (dev, ino) ownership-checked release
      assert.equal(LOCK_STALE_TTL_MS, 60_000);
      const lockTestPath = join(tmpRoot, "lock-test", "state.json.lock");
      mkdirSync(join(tmpRoot, "lock-test"), { recursive: true });
      writeFileSync(lockTestPath, `${process.pid}\n`, "utf8");
      const expiredTime = new Date(Date.now() - LOCK_STALE_TTL_MS - 5000);
      utimesSync(lockTestPath, expiredTime, expiredTime);
      probeAndCleanStaleLock(lockTestPath);
      assert.equal(existsSync(lockTestPath), false);

      const lockId = acquireStateLock(lockTestPath);
      assert.equal(existsSync(lockTestPath), true);
      // Simulate another process replacing the lock file with a new inode
      // Create a distinct file before replacing so ext4 cannot immediately reuse lockId.ino
      const replacementLockPath = join(
        tmpRoot,
        "lock-test",
        "state.json.lock.replacement",
      );
      writeFileSync(replacementLockPath, "999999\n", "utf8");
      renameSync(replacementLockPath, lockTestPath);
      const replacementStat = statSync(lockTestPath);
      assert.notEqual(replacementStat.ino, lockId.ino);
      // releaseStateLock with old identity must NOT delete the replacement lock
      releaseStateLock(lockTestPath, lockId);
      assert.equal(existsSync(lockTestPath), true);
      assert.equal(readFileSync(lockTestPath, "utf8"), "999999\n");
      rmSync(lockTestPath);

      // 9. scanTranscriptTail rejects non-regular files (FIFO) without blocking
      const fifoPath = join(tmpRoot, "test.fifo");
      const mkfifoRes = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
      assert.equal(mkfifoRes.status, 0);
      assert.throws(() => scanTranscriptTail(fifoPath), /not a regular file/i);

      const runShell = (
        cmdArgs: string[],
        options: { env: NodeJS.ProcessEnv; input?: string },
      ) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>(
          (resolve, reject) => {
            const child = spawn("sh", cmdArgs, {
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
            child.stdin.on("error", () => {});
            if (options.input !== undefined) {
              child.stdin.end(options.input);
            } else {
              child.stdin.end();
            }
          },
        );

      // 10. install.sh hardening: HTTPS/loopback, control-char reject, POSIX single-quote escaping, atomic mv
      const installScriptText = readFileSync(installScript, "utf8");
      const atomicDir = join(tmpRoot, "atomic-inst");
      mkdirSync(atomicDir, { recursive: true });
      writeFileSync(join(atomicDir, "filter.mjs"), "// original\n", "utf8");

      const pwnMarker = join(tmpRoot, "pwned-marker");
      const specialDir = join(
        tmpRoot,
        `dir "q" $(touch ${pwnMarker}) \`touch ${pwnMarker}\` 's'`,
      );
      const specialCfgDir = join(tmpRoot, "special-cfg");
      const specialCfg = join(specialCfgDir, "config.json");
      const specialHooksDir = join(tmpRoot, "special-hooks");
      const specialHooks = join(specialHooksDir, "hooks.json");

      const [
        installHttpFail,
        installRawBaseFail,
        installCtrlFail,
        installEmptyFail,
        installSpecial,
      ] = await Promise.all([
        runShell(
          [installScript, "--url", "http://embercline.uyuris.dev", "--no-hook"],
          {
            env: {
              ...process.env,
              HOME: tmpRoot,
              EMBERCLINE_INSTALL_DIR: join(tmpRoot, "inst-http-fail"),
              EMBERCLINE_CONFIG_FILE: join(
                tmpRoot,
                "inst-http-fail",
                "cfg.json",
              ),
            },
          },
        ),
        runShell(["-s", "--", "--url", baseUrl, "--no-hook"], {
          input: installScriptText,
          env: {
            ...process.env,
            HOME: tmpRoot,
            EMBERCLINE_RAW_BASE: "http://embercline.uyuris.dev/client",
            EMBERCLINE_INSTALL_DIR: join(tmpRoot, "inst-raw-fail"),
            EMBERCLINE_CONFIG_FILE: join(tmpRoot, "inst-raw-fail", "cfg.json"),
          },
        }),
        runShell([installScript, "--url", baseUrl, "--no-hook"], {
          env: {
            ...process.env,
            HOME: tmpRoot,
            EMBERCLINE_INSTALL_DIR: join(tmpRoot, "bad\npath"),
            EMBERCLINE_CONFIG_FILE: join(tmpRoot, "ctrl-cfg.json"),
          },
        }),
        runShell(["-s", "--", "--url", baseUrl, "--no-hook"], {
          input: installScriptText,
          env: {
            ...process.env,
            HOME: tmpRoot,
            EMBERCLINE_RAW_BASE: `${baseUrl}/empty`,
            EMBERCLINE_INSTALL_DIR: atomicDir,
            EMBERCLINE_CONFIG_FILE: join(tmpRoot, "atomic-cfg.json"),
          },
        }),
        runShell([installScript, "--url", baseUrl], {
          env: {
            ...process.env,
            HOME: tmpRoot,
            EMBERCLINE_INSTALL_DIR: specialDir,
            EMBERCLINE_CONFIG_FILE: specialCfg,
            AGY_HOOKS_FILE: specialHooks,
          },
        }),
      ]);

      assert.notEqual(installHttpFail.status, 0);
      assert.equal(existsSync(join(tmpRoot, "inst-http-fail")), false);
      assert.notEqual(installRawBaseFail.status, 0);
      assert.notEqual(installCtrlFail.status, 0);
      assert.match(installCtrlFail.stderr, /control characters/i);
      assert.notEqual(installEmptyFail.status, 0);
      assert.equal(
        readFileSync(join(atomicDir, "filter.mjs"), "utf8"),
        "// original\n",
      );
      assert.deepEqual(
        readdirSync(atomicDir).filter((f) => f.endsWith(".tmp")),
        [],
      );
      assert.equal(
        installSpecial.status,
        0,
        `install.sh failed: ${installSpecial.stderr}`,
      );
      assert.equal(statSync(specialCfgDir).mode & 0o777, 0o700);
      assert.equal(statSync(specialCfg).mode & 0o777, 0o600);
      assert.equal(statSync(specialHooks).mode & 0o777, 0o600);
      const hooksJson = JSON.parse(readFileSync(specialHooks, "utf8")) as {
        embercline: { Stop: Array<{ command: string }> };
      };
      const hookCmd = hooksJson.embercline.Stop[0]?.command ?? "";
      assert.ok(hookCmd.startsWith("node '"));
      assert.ok(hookCmd.endsWith("' --hook"));

      // Execute the generated command through /bin/sh -c and verify end-to-end --hook execution and zero injection
      const execHook = await runShell(["-c", hookCmd], {
        input: "{}",
        env: {
          ...baseEnv,
          EMBERCLINE_CONFIG_FILE: specialCfg,
        },
      });
      assert.equal(execHook.status, 0);
      assert.equal(execHook.stdout, "{}\n");
      assert.equal(execHook.stderr, "");
      assert.equal(existsSync(pwnMarker), false);
    } finally {
      server.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
