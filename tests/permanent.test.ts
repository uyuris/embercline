import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyReadRatioBand,
  evaluateTranscriptPairs,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_GAP_SECONDS,
} from "../client/filter.mjs";
import {
  ValidationError,
  validateObservationInput,
  validateWeatherQueryFromJson,
  validateWeatherQueryFromSearchParams,
} from "../src/normalize.ts";
import {
  buildWeatherSnapshot,
  createEmptyRingSlots,
  RING_SLOT_COUNT,
  recordRingObservation,
} from "../src/ring-aggregator.ts";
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
        // 9. Switch to unsupported model -> excluded (model_mismatch)
        makeResponse(10, baseEpoch + 420, "claude-opus-5", 250, 750),
        // 10. Consecutive unsupported model -> excluded (unsupported_model)
        makeResponse(11, baseEpoch + 480, "claude-opus-5", 250, 750),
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
      [11, false, "unsupported_model"],
    ]);

    assert.equal(result.observations.length, 2);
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

    // Unsupported model rejected
    assert.throws(
      () =>
        validateObservationInput(
          {
            model: "gpt-5",
            route: "agy-cli",
            gap_seconds: 60,
            cache_hit: true,
            read_ratio_band: "75_100",
          },
          "EU",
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
    );

    // POST { observation, query } snapshot and GET /api/v1/weather snapshot must share identical schema and output
    const getDefaultSnapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromSearchParams(new URLSearchParams()),
      nowMs,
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
    );
    const getFilteredSnapshot = buildWeatherSnapshot(
      slots,
      getFilteredQuery,
      nowMs,
    );
    assert.deepEqual(postFilteredSnapshot, getFilteredSnapshot);
    assert.deepEqual(Object.keys(postFilteredSnapshot), Object.keys(snapshot));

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
});
