import assert from "node:assert/strict";
import childProcess, { type SpawnOptions, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Duplex, Readable } from "node:stream";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import {
  acquireStateLock,
  buildConversationTurn,
  buildRecordObservation,
  CLIENT_VERSION,
  fetchWeatherSnapshot,
  LOCK_STALE_TTL_MS,
  MAX_STDIN_BYTES,
  parseArgs,
  postRecordObservation,
  prepareStateFile,
  probeAndCleanStaleLock,
  recordConversationTurn,
  releaseStateLock,
  removeInvalidRecordStatus,
  runDefaultMode,
  runMain,
  runSend,
} from "../client/embercline-hook.mjs";
import {
  BASE_MODEL_RE as CLIENT_BASE_MODEL_RE,
  EFFORT_SUFFIX_RE as CLIENT_EFFORT_SUFFIX_RE,
  MIN_PREVIOUS_TOTAL_INPUT_TOKENS as CLIENT_MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
  ROUTE_RE as CLIENT_ROUTE_RE,
  classifyReadRatioBand,
  normalizeBaseModel as clientNormalizeBaseModel,
  computeLocalSettingsHash,
  evaluateTranscriptPairs,
  isLoopbackHost,
  MAX_FUTURE_SKEW_SECONDS,
  MAX_GAP_SECONDS,
  normalizeEndpointUrl,
  SCAN_CHUNK_BYTES,
  scanTranscript,
  validateWeatherQueryParams,
} from "../client/filter.mjs";
import packageJson from "../package.json" with { type: "json" };
import {
  checkEdgeCircuitBreaker,
  resetEdgeCircuitBreakerMemory,
} from "../src/circuit-breaker.ts";
import {
  BASE_MODEL_RE,
  DEFAULT_ROUTE,
  EFFORT_SUFFIX_RE,
  MAX_BATCH_OBSERVATIONS,
  MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
  normalizeBaseModel,
  ROUTE_RE,
  ValidationError,
  validateObservationRequestBody,
  validateObservations,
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
  makeCounterKey,
  parseMinSeriesSamples,
  RING_SLOT_COUNT,
  recordRingObservation,
} from "../src/ring-aggregator.ts";
import type {
  CoarseRegion,
  Env,
  InvalidObservationsBody,
  NormalizedObservation,
  ObservationResponse,
  WeatherSeries,
  WeatherSnapshot,
} from "../src/types.ts";
import {
  DAILY_WRITE_CAP,
  EmberclineWeatherDO,
  MONTHLY_WRITE_CAP,
} from "../src/weather-do.ts";
import {
  CLIENT_VERSION_HEADER,
  createWorkerHandler,
  MAX_POST_BODY_BYTES,
  RING_EDGE_CACHE_URL,
} from "../src/worker.ts";
import {
  aggregateModelHeatmaps,
  formatHitRatePercent,
} from "../web/src/heatmap.ts";
import { parseWeatherSnapshot } from "../web/src/types.ts";

interface SyntheticResponse {
  step_index: number;
  epoch: number;
  model: string;
  input_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  follows_skipped_row: boolean;
}

function validateObservationInput(
  raw: unknown,
  region: CoarseRegion,
): NormalizedObservation {
  const [observation] = validateObservations([raw], region);
  assert.ok(observation);
  return observation;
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
    follows_skipped_row: false,
  };
}

/**
 * Lets `run` see this process as a new one with exactly `args` and `env`, and
 * returns what it wrote and the status it would have ended with.
 */
async function asNode(
  args: string[],
  env: NodeJS.ProcessEnv,
  onExit: () => void,
  run: () => Promise<void>,
) {
  const saved = {
    argv: process.argv,
    env: process.env,
    home: process.env.HOME,
    exit: process.exit,
    exitCode: process.exitCode,
    stdoutWrite: process.stdout.write,
    stderrWrite: process.stderr.write,
  };
  // os.homedir() reads HOME from the environment of the process, not from process.env
  const setHome = (home: string | undefined) => {
    if (home === undefined) {
      delete saved.env.HOME;
    } else {
      saved.env.HOME = home;
    }
  };
  const result = { status: 0, stdout: "", stderr: "" };
  try {
    process.argv = [process.execPath, ...args];
    process.exitCode = undefined;
    process.exit = ((code) => {
      process.exitCode = code ?? process.exitCode;
      onExit();
    }) as typeof process.exit;
    // The CLI writes strings; the test runner reports its own events as bytes
    process.stdout.write = ((chunk: string | Uint8Array) => {
      if (typeof chunk !== "string") {
        return saved.stdoutWrite.call(process.stdout, chunk);
      }
      result.stdout += chunk;
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      result.stderr += chunk;
      return true;
    }) as typeof process.stderr.write;
    process.env = { ...env };
    setHome(env.HOME);
    await run();
    result.status = Number(process.exitCode ?? 0);
    return result;
  } finally {
    process.argv = saved.argv;
    process.exit = saved.exit;
    process.exitCode = saved.exitCode;
    process.stdout.write = saved.stdoutWrite;
    process.stderr.write = saved.stderrWrite;
    process.env = saved.env;
    setHome(saved.home);
  }
}

let entryRuns = 0;

/**
 * Runs a CLI file as `node <script> <args>` would, without starting a process:
 * a new copy of the module sees itself as the entry point and gets exactly `env`.
 * Returns at process.exit, or without `exits` once the synchronous run is over.
 */
async function runEntry(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  { exits = false } = {},
) {
  const exited = Promise.withResolvers<void>();
  let deadline: NodeJS.Timeout | undefined;
  try {
    return await asNode([script, ...args], env, exited.resolve, async () => {
      await import(`${pathToFileURL(script).href}?entry=${entryRuns++}`);
      if (exits) {
        deadline = setTimeout(
          () => exited.reject(new Error(`${script} did not exit`)),
          5_000,
        );
        await exited.promise;
      } else {
        await new Promise(setImmediate);
      }
    });
  } finally {
    clearTimeout(deadline);
  }
}

const shQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

/**
 * Runs a script as `node -e <script>` would, without starting a process: the
 * script gets exactly `cwd` and `env`, and an uncaught error ends it with status 1.
 */
async function runNodeEval(
  script: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const savedCwd = process.cwd();
  const exited = new Error("exit");
  let uncaught: unknown;
  const evaluate = new Function("require", "script", "return eval(script)");
  const result = await asNode(
    [],
    env,
    () => {
      throw exited;
    },
    async () => {
      try {
        process.chdir(cwd);
        await evaluate(createRequire(import.meta.url), script);
      } catch (err) {
        uncaught = err;
      } finally {
        process.chdir(savedCwd);
      }
    },
  );
  if (uncaught !== undefined && uncaught !== exited) {
    result.status = 1;
    result.stderr += (uncaught as Error).stack;
  }
  return result;
}

/** Reads the output of `export -p`, which quotes values with '...' or "...". */
function parseExports(text: string): NodeJS.ProcessEnv {
  const quoted = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"/g;
  return Object.fromEntries(
    Array.from(
      text.matchAll(/^export (\w+)=((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*")*)$/gm),
      ([, key, value = ""]) => [
        key,
        value.replace(
          quoted,
          (_, single?: string, double?: string) =>
            single ?? (double ?? "").replace(/\\([\s\S])/g, "$1"),
        ),
      ],
    ),
  );
}

/**
 * Starts one shell that runs every script given to `run` in a fresh subshell
 * with `set -e`, and returns its stdout.
 *
 * `inProcess` holds a function for scripts that start `sh <file>`: a real `sh`
 * reads the file with `$0` set to it, but each `node -e <script>` in it runs in
 * this process, with the directory and variables that node would inherit.
 * `inProcessFiles` also runs the commands that place and remove files in this process.
 * `node` holds the replacement of node for scripts that run in the shell itself.
 */
function startShell({ cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }) {
  const dir = mkdtempSync(join(tmpdir(), "embercline-shell-"));
  const file = (part: string) => join(dir, part);
  const child = spawn(
    "sh",
    [
      "-c",
      `while read -r go <&3; do
  (set -e; . "$1/script") >"$1/stdout" 2>"$1/stderr"
  printf '%s\\4\n' "$?" >&3
done`,
      "sh",
      dir,
    ],
    { cwd, env, stdio: ["ignore", "inherit", "inherit", "pipe"] },
  );
  const exit = once(child, "exit");
  const channel = child.stdio[3] as Duplex;
  channel.setEncoding("utf8");
  const chunks = channel[Symbol.asyncIterator]();
  let unread = "";
  // The shell ends each message with "\x04\n"
  const nextMessage = async () => {
    let end = unread.indexOf("\x04\n");
    while (end === -1) {
      const { value, done } = await chunks.next();
      if (done) {
        return "";
      }
      unread += value;
      end = unread.indexOf("\x04\n");
    }
    const message = unread.slice(0, end);
    unread = unread.slice(end + 2);
    return message;
  };
  const node = `node() {
  { printf '%s\\0' node "$@"; pwd; printf '\\0'; export -p; printf '\\4\n'; } >&3
  read -r go <&3 || exit 1
  . ${shQuote(file("reply"))}
}
`;
  const files = `answer_files() {
  { printf '%s\\0' files "$@"; umask; printf '\\4\n'; } >&3
  read -r status <&3 && IFS= read -r output <&3 || exit 1
  if [ -n "$output" ]; then printf '%s\n' "$output"; fi
  return "$status"
}
${["cp", "mv", "chmod", "mkdir", "dirname", "rm", "rmdir"].map((name) => `${name}() { answer_files ${name} "$@"; }\n`).join("")}`;
  const inProcess = `sh() { command sh -c ${shQuote(`${node}. "$0"`)} "$@"; }
`;
  const inProcessFiles = `sh() { command sh -c ${shQuote(`${node}${files}. "$0"`)} "$@"; }
`;
  const answerFiles = ([command, ...args]: string[], umask: string) => {
    const mask = Number.parseInt(umask, 8);
    const [first = "", second = ""] = args;
    let stdout = "";
    let status = 0;
    if (command === "rm" && first === "-f") {
      for (const path of args.slice(1)) {
        rmSync(path, { force: true });
      }
    } else if (command === "rmdir" && args.length === 1) {
      try {
        rmdirSync(first);
      } catch {
        status = 1;
      }
    } else if (args.length !== 2) {
      assert.fail(`${command} ${args.join(" ")}`);
    } else if (command === "cp") {
      copyFileSync(first, second);
      chmodSync(second, statSync(first).mode & 0o777 & ~mask);
    } else if (command === "mv") {
      renameSync(first, second);
    } else if (command === "chmod") {
      chmodSync(second, Number.parseInt(first, 8));
    } else if (command === "mkdir" && first === "-p") {
      mkdirSync(second, { recursive: true, mode: 0o777 & ~mask });
    } else if (command === "dirname" && first === "--") {
      stdout = dirname(second);
    } else {
      assert.fail(`${command} ${args.join(" ")}`);
    }
    channel.write(`${status}\n${stdout}\n`);
  };
  const answerNode = async (args: string[], cwd: string, exported: string) => {
    const [flag, script] = args;
    assert.ok(flag === "-e" && script && args.length === 2, args.join(" "));
    const result = await runNodeEval(
      script,
      cwd.slice(0, -1),
      parseExports(exported),
    );
    writeFileSync(
      file("reply"),
      `printf %s ${shQuote(result.stdout)}
printf %s ${shQuote(result.stderr)} >&2
return ${result.status}
`,
    );
    channel.write("\n");
  };
  return {
    node,
    inProcess,
    inProcessFiles,
    async run(script: string) {
      writeFileSync(file("script"), script);
      channel.write("\n");
      let message = await nextMessage();
      while (message.includes("\0")) {
        const [command, ...fields] = message.split("\0");
        if (command === "node") {
          const [cwd = "", exported = ""] = fields.splice(-2);
          await answerNode(fields, cwd, exported);
        } else {
          answerFiles(fields.slice(0, -1), fields.at(-1) ?? "");
        }
        message = await nextMessage();
      }
      assert.equal(message, "0", readFileSync(file("stderr"), "utf8"));
      return readFileSync(file("stdout"), "utf8");
    },
    async close() {
      channel.end();
      await exit;
      rmSync(dir, { recursive: true, force: true });
    },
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
    assert.equal(classifyReadRatioBand(1, 0), "75_100");

    const baseEpoch = 1_760_000_000;
    const settingsHashA = "hash-a";
    const settingsHashB = "hash-b";

    const scan = {
      responses: [
        // 1. First turn -> excluded (first_turn)
        makeResponse(1, baseEpoch, "gemini-4-neon-medium", 10000, 0),
        // 2. Exact 50% boundary (5000/10000) -> accepted, cache_hit=false, band="25_50"
        makeResponse(2, baseEpoch + 60, "gemini-4-neon-medium", 5000, 5000),
        // 3. Just above 50% boundary (5001/10000) -> accepted, cache_hit=true, band="50_75"
        makeResponse(3, baseEpoch + 120, "gemini-4-neon-medium", 4999, 5001),
        // 4. Effort suffix change (medium -> high) -> excluded (model_mismatch)
        makeResponse(4, baseEpoch + 180, "gemini-4-neon-high", 2000, 9000),
        // 5. Same high model, settings change at step 5 -> excluded (user_settings_change)
        makeResponse(6, baseEpoch + 240, "gemini-4-neon-high", 2000, 9000),
        // 6. Total tokens decreased (11000 -> 10000) -> excluded (input_tokens_decreased)
        makeResponse(7, baseEpoch + 300, "gemini-4-neon-high", 2000, 8000),
        // 7. Negative gap (-1s) -> excluded (gap_out_of_range)
        makeResponse(8, baseEpoch + 299, "gemini-4-neon-high", 1000, 9000),
        // 8. Non-positive total tokens (0) -> excluded (input_tokens_decreased)
        makeResponse(9, baseEpoch + 360, "gemini-4-neon-high", 0, 0),
        // 9. Switch to new valid model -> excluded (model_mismatch)
        makeResponse(10, baseEpoch + 420, "claude-opus-5-high", 2500, 7500),
        // 10. Consecutive new valid model -> accepted with effort stripped
        makeResponse(11, baseEpoch + 480, "claude-opus-5-high", 2500, 7500),
        // 11. Switch to invalid model format -> excluded (model_mismatch)
        makeResponse(12, baseEpoch + 540, "bad/model", 2500, 7500),
        // 12. Consecutive invalid model format -> excluded (unsupported_model)
        makeResponse(13, baseEpoch + 580, "bad/model", 2500, 7500),
      ],
      settingsChangeSteps: [5],
      truncated: false,
      regenerated: false,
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
      [8, false, "gap_out_of_range"],
      [9, false, "input_tokens_decreased"],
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
      age_seconds: 540,
      cache_hit: false,
      read_ratio_band: "25_50",
    });
    assert.deepEqual(result.observations[1], {
      model: "gemini-4-neon",
      route: "agy-cli",
      gap_seconds: 60,
      age_seconds: 480,
      cache_hit: true,
      read_ratio_band: "50_75",
    });
    assert.deepEqual(result.observations[2], {
      model: "claude-opus-5",
      route: "agy-cli",
      gap_seconds: 60,
      age_seconds: 120,
      cache_hit: true,
      read_ratio_band: "75_100",
    });

    // Hits are judged against the previous turn's total, read in one scan or restored from the cursor
    const growing = [
      makeResponse(1, baseEpoch, "gpt-5", 11577, 0),
      makeResponse(2, baseEpoch + 10, "gpt-5", 30661 - 11578, 11578),
      makeResponse(3, baseEpoch + 20, "gpt-5", 40000 - 15330, 15330),
      makeResponse(4, baseEpoch + 30, "gpt-5", 50000 - 20000, 20000),
      makeResponse(5, baseEpoch + 40, "gpt-5", 60000 - 25001, 25001),
    ];
    const evaluateGrowing = (
      responses: SyntheticResponse[],
      cursor: Parameters<typeof evaluateTranscriptPairs>[1]["cursor"],
    ) =>
      evaluateTranscriptPairs(
        {
          responses,
          settingsChangeSteps: [],
          truncated: false,
          regenerated: false,
        },
        {
          cursor,
          currentSettingsHash: settingsHashA,
          nowEpoch: baseEpoch + 40,
        },
      );
    const continuous = evaluateGrowing(growing, null);
    assert.deepEqual(
      continuous.observations.map((o) => [o.cache_hit, o.read_ratio_band]),
      [
        [true, "75_100"],
        [false, "25_50"],
        [false, "25_50"],
        [true, "50_75"],
      ],
    );
    assert.deepEqual(
      growing
        .slice(1)
        .flatMap(
          (_, i) =>
            evaluateGrowing(
              growing.slice(i, i + 2),
              continuous.plan[i]?.cursor ?? null,
            ).observations,
        ),
      continuous.observations,
    );

    // Up to 4,100 tokens of previous total input, hits and misses are excluded alike; the turn after is
    // measured from the excluded one, in one scan or restored from the cursor
    for (const [previous, reason] of [
      [2578, "input_too_short"],
      [4100, "input_too_short"],
      [4101, null],
    ] as const) {
      for (const read of [previous, 0]) {
        const turns = [
          makeResponse(1, baseEpoch, "gpt-5", previous, 0),
          makeResponse(2, baseEpoch + 10, "gpt-5", 10_000 - read, read),
          makeResponse(3, baseEpoch + 30, "gpt-5", 9999, 5001),
        ];
        const whole = evaluateGrowing(turns, null);
        assert.deepEqual(
          whole.evaluations.map((e) => e.reason),
          ["first_turn", reason, null],
        );
        assert.deepEqual(
          whole.observations.map((o) => [
            o.gap_seconds,
            o.cache_hit,
            o.read_ratio_band,
          ]),
          [
            ...(reason === null
              ? [[10, read > 0, read > 0 ? "75_100" : "0"]]
              : []),
            [20, true, "50_75"],
          ],
        );
        for (const sent of [1, 2]) {
          const resumed = evaluateGrowing(
            turns,
            whole.plan[sent - 1]?.cursor ?? assert.fail(),
          );
          assert.deepEqual(resumed.evaluations, whole.evaluations.slice(sent));
          assert.deepEqual(resumed.nextCursor, whole.nextCursor);
        }
      }
    }
    // A decrease is reported before a short input, and a short input before the gap
    assert.deepEqual(
      evaluateGrowing(
        [
          makeResponse(1, baseEpoch, "gpt-5", 3000, 0),
          makeResponse(2, baseEpoch + 10, "gpt-5", 2000, 0),
          makeResponse(3, baseEpoch + 5, "gpt-5", 9000, 0),
        ],
        null,
      ).evaluations.map((e) => e.reason),
      ["first_turn", "input_tokens_decreased", "input_too_short"],
    );
    assert.equal(
      CLIENT_MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
      MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
    );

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
        gap: "420",
      }),
      {
        resolution_minutes: 5,
        window_minutes: 30,
        model: "gpt-5",
        region: "APAC",
        route: "agy-cli",
        gap_seconds: 420,
      },
    );
    assert.throws(() => validateWeatherQueryParams({ model: "bad/model" }));
    for (const region of ["JP", "SELF", "auto"]) {
      assert.throws(() => validateWeatherQueryParams({ region }));
    }
    assert.throws(() => validateWeatherQueryParams({ route: "BAD ROUTE" }));
    assert.throws(() => validateWeatherQueryParams({ resolution: "11" }));
    assert.throws(() => validateWeatherQueryParams({ window: "4" }));

    // Gap boundary: 3601s -> excluded (gap_out_of_range), exact 3600s -> accepted
    const gapBoundaryOver = evaluateTranscriptPairs(
      {
        responses: [
          makeResponse(9, baseEpoch + 359, "gemini-4-neon-high", 1000, 9000),
          makeResponse(12, baseEpoch + 3960, "gemini-4-neon-high", 1000, 9000),
        ],
        settingsChangeSteps: [],
        truncated: false,
        regenerated: false,
      },
      {
        cursor: {
          last_step_index: 9,
          last_epoch: baseEpoch + 359,
          last_model: "gemini-4-neon-high",
          last_total_tokens: 10_000,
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
          makeResponse(12, baseEpoch + 3960, "gemini-4-neon-high", 1000, 9000),
          makeResponse(13, baseEpoch + 7560, "gemini-4-neon-high", 2500, 7500),
        ],
        settingsChangeSteps: [],
        truncated: false,
        regenerated: false,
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
      age_seconds: 0,
      cache_hit: true,
      read_ratio_band: "75_100",
    });

    // Local settings hash change since the cursor -> every unsent pair excluded (settings_hash_changed)
    const nextScan = {
      responses: [
        makeResponse(13, baseEpoch + 7560, "gemini-4-neon-high", 2500, 7500),
        makeResponse(14, baseEpoch + 7740, "gemini-4-neon-high", 2000, 8000),
        makeResponse(15, baseEpoch + 7745, "gemini-4-neon-high", 2000, 8000),
      ],
      settingsChangeSteps: [],
      truncated: false,
      regenerated: false,
    };
    const hashChanged = evaluateTranscriptPairs(nextScan, {
      cursor: {
        last_step_index: 13,
        last_epoch: baseEpoch + 7560,
        last_model: "gemini-4-neon-high",
        last_total_tokens: 10_000,
        last_settings_hash: settingsHashA,
        updated_epoch: baseEpoch + 7560,
      },
      currentSettingsHash: settingsHashB,
      nowEpoch: baseEpoch + 7750,
    });
    assert.equal(hashChanged.observations.length, 0);
    assert.deepEqual(
      hashChanged.evaluations.map((e) => [e.step_index, e.reason]),
      [
        [14, "settings_hash_changed"],
        [15, "settings_hash_changed"],
      ],
    );

    // 60-minute freshness guard: stale_observation (>3600s old), future_observation (>300s ahead),
    // exact boundaries accepted, and cursor advances even on excluded turns.
    assert.equal(MAX_GAP_SECONDS, 3600);
    assert.equal(MAX_FUTURE_SKEW_SECONDS, 300);

    const freshnessNow = baseEpoch + 20_000;
    const freshnessScan = {
      responses: [
        // Step 1: older first turn
        makeResponse(1, freshnessNow - 3700, "gemini-4-neon-medium", 10000, 0),
        // Step 2: 3601s old -> stale_observation (prev & cursor still advance)
        makeResponse(
          2,
          freshnessNow - MAX_GAP_SECONDS - 1,
          "gemini-4-neon-medium",
          2000,
          8000,
        ),
        // Step 3: exact 3600s old boundary (gap=1s from step 2) -> accepted
        makeResponse(
          3,
          freshnessNow - MAX_GAP_SECONDS,
          "gemini-4-neon-medium",
          2000,
          8000,
        ),
        // Step 4: fresh turn (gap=3600s from step 3, age=0s) -> accepted
        makeResponse(4, freshnessNow, "gemini-4-neon-medium", 2000, 8000),
        // Step 5: exact +300s future boundary -> accepted
        makeResponse(
          5,
          freshnessNow + MAX_FUTURE_SKEW_SECONDS,
          "gemini-4-neon-medium",
          2000,
          8000,
        ),
        // Step 6: +301s future -> future_observation (cursor still advances to step 6)
        makeResponse(
          6,
          freshnessNow + MAX_FUTURE_SKEW_SECONDS + 1,
          "gemini-4-neon-medium",
          2000,
          8000,
        ),
      ],
      settingsChangeSteps: [],
      truncated: false,
      regenerated: false,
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
    assert.deepEqual(
      freshnessResult.observations.map((o) => o.age_seconds),
      [3600, 0, 0],
    );
    assert.equal(freshnessResult.nextCursor?.last_step_index, 6);
    assert.equal(
      freshnessResult.nextCursor?.last_epoch,
      freshnessNow + MAX_FUTURE_SKEW_SECONDS + 1,
    );
    assert.equal(freshnessResult.nextCursor?.updated_epoch, freshnessNow);
  });

  it("keeps the settings hash across cache-neutral settings and changes it for everything else", () => {
    const home = mkdtempSync(join(tmpdir(), "embercline-settings-"));
    try {
      const cli = ".gemini/antigravity-cli/settings.json";
      const raw = [
        ".gemini/config/config.json",
        ".gemini/config/hooks.json",
        ".gemini/config/mcp_config.json",
      ];
      const write = (rel: string, content: string | Buffer) =>
        writeFileSync(join(home, rel), content);
      const digest = () => computeLocalSettingsHash({ homeDir: home });
      const digestOf = (content: string | Buffer) => {
        write(cli, content);
        return digest();
      };
      mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true });
      mkdirSync(join(home, ".gemini/config"));
      for (const rel of raw) {
        write(rel, '{"a":1,"title":"t"}');
      }

      const base =
        '{"model":"m","showTips":true,"nest":{"b":[1,2],"a":{"title":"x"}}}';
      const baseHash = digestOf(base);
      for (const same of [
        // Cache-neutral keys added, changed, and removed again
        `{"trustedWorkspaces":["/w"],"title":"t","showFeedbackSurvey":false,${base.slice(1)}`,
        `{"trustedWorkspaces":["/w","/x"],"title":{"command":"c"},"showFeedbackSurvey":true,${base.slice(1)}`,
        base,
        // Key order and whitespace
        '{ "nest": {"a": {"title": "x"},\n "b": [1, 2]},\n "showTips": true, "model": "m" }\n',
      ]) {
        assert.equal(digestOf(same), baseHash, same);
      }

      const changed: Array<string | Buffer> = [
        `{"unknown":1,${base.slice(1)}`,
        `{"__proto__":{"a":1},${base.slice(1)}`,
        base.replace('"m"', '"n"'),
        base.replace("true", "false"),
        base.replace("[1,2]", "[2,1]"),
        base.replace('"title":"x"', '"title":"y"'),
        // Not JSON with an object at the top level: broken, array, null, BOM, invalid UTF-8
        base.slice(0, -1),
        `[${base}]`,
        "null",
        `\uFEFF${base}`,
        Buffer.from(base.replace('"m"', '"\xff"'), "latin1"),
        Buffer.from(base.replace('"m"', '"\xfe"'), "latin1"),
      ];
      const hashes = [baseHash, ...changed.map(digestOf)];
      rmSync(join(home, cli));
      hashes.push(digest());
      write(cli, base);
      for (const rel of raw) {
        // The other files are compared byte for byte
        write(rel, '{"a":1, "title":"t"}');
        hashes.push(digest());
        write(rel, '{"a":1,"title":"t"}');
      }
      assert.equal(new Set(hashes).size, hashes.length);
      assert.equal(digest(), baseHash);

      // Digest shared with the fleet's own sender
      for (const [rel, content] of [
        [raw[0], '{"a":1}'],
        [raw[1], '{"b":2}'],
        [raw[2], '{"c":3}'],
      ] as const) {
        write(rel as string, content);
      }
      assert.equal(
        digestOf(
          '{"b":1,"10":1,"9":2,"__proto__":{"2":0,"10":{"title":1}},"B":3}',
        ),
        "808c9e47dbc030ccf7b0934360f30738849b0b0d2372cc136e0c76f183cba042",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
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
      "APAC",
    );
    assert.deepEqual(normalized3600, {
      model: "gemini-4-neon",
      region: "APAC",
      route: "agy-cli",
      read_ratio_band: "75_100",
      gap_seconds: 3600,
      gap_minute: 59,
      age_seconds: 0,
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
      "NAM",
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
          "APAC",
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
          "EUR",
        ),
      ValidationError,
    );
    // The query has one set of names: GET and POST reject the same input with the same message
    const allowedNames =
      "resolution_minutes, window_minutes, model, region, route, gap_seconds";
    for (const [input, message] of [
      ...["resolution", "window", "gap", ""].map((name) => [
        { model: "gpt-5", [name]: 5, extra: 1 },
        `unknown query field "${name}"; allowed fields: ${allowedNames}`,
      ]),
      [
        { [`a\n\u202e${"b".repeat(100)}`]: 5 },
        `unknown query field "a??${"b".repeat(37)}"; allowed fields: ${allowedNames}`,
      ],
      [
        { resolution_minutes: 11 },
        "resolution_minutes must be an integer between 1 and 10",
      ],
      [
        { window_minutes: 4 },
        "window_minutes must be an integer between 5 and 60",
      ],
      [
        { gap_seconds: 3601 },
        "gap_seconds must be an integer between 0 and 3600",
      ],
    ] as Array<[Record<string, string | number>, string]>) {
      const expected = { name: "ValidationError", message };
      assert.throws(
        () => validateWeatherQueryFromJson(input, "APAC"),
        expected,
      );
      const params = new URLSearchParams(
        Object.entries(input).map(([name, value]) => [name, String(value)]),
      );
      assert.throws(
        () => validateWeatherQueryFromSearchParams(params, "APAC"),
        expected,
      );
    }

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
      "EUR",
    );
    assert.deepEqual(minHit, {
      model: "gpt-5",
      region: "EUR",
      route: DEFAULT_ROUTE,
      read_ratio_band: "75_100",
      gap_seconds: 90,
      gap_minute: 1,
      age_seconds: 0,
      cache_hit: true,
    });
    const minMiss = validateObservationInput(
      { model: "gpt-5", gap_seconds: 30, cache_hit: false },
      "APAC",
    );
    assert.equal(minMiss.route, "custom");
    assert.equal(minMiss.read_ratio_band, "0");

    // Raw token form: 50% exact is miss ("25_50"), >50% is hit ("50_75"), boundaries verified
    const rawExact50 = validateObservationInput(
      {
        model: "gpt-5",
        gap_seconds: 60,
        previous_total_input_tokens: 10_000,
        total_input_tokens: 30_000,
        cache_read_tokens: 5000,
      },
      "APAC",
    );
    assert.equal(rawExact50.cache_hit, false);
    assert.equal(rawExact50.read_ratio_band, "25_50");
    assert.equal(rawExact50.route, "custom");

    const rawAbove50 = validateObservationInput(
      {
        model: "gpt-5",
        route: "sdk-a",
        gap_seconds: 60,
        previous_total_input_tokens: 10_000,
        total_input_tokens: 30_000,
        cache_read_tokens: 5001,
      },
      "NAM",
    );
    assert.equal(rawAbove50.cache_hit, true);
    assert.equal(rawAbove50.read_ratio_band, "50_75");
    assert.equal(rawAbove50.route, "sdk-a");

    const rawAllRead = validateObservationInput(
      {
        model: "gpt-5",
        gap_seconds: 60,
        previous_total_input_tokens: 10_000,
        total_input_tokens: 30_000,
        cache_read_tokens: 10000,
      },
      "APAC",
    );
    assert.equal(rawAllRead.cache_hit, true);
    assert.equal(rawAllRead.read_ratio_band, "75_100");

    const rawBeyondPrevious = validateObservationInput(
      {
        model: "gpt-5",
        gap_seconds: 60,
        previous_total_input_tokens: 11577,
        total_input_tokens: 30661,
        cache_read_tokens: 11578,
      },
      "APAC",
    );
    assert.equal(rawBeyondPrevious.cache_hit, true);
    assert.equal(rawBeyondPrevious.read_ratio_band, "75_100");

    // Raw token form with matching explicit cache_hit/read_ratio_band passes; mismatch fails
    const rawWithMatching = validateObservationInput(
      {
        model: "gpt-5",
        gap_seconds: 60,
        previous_total_input_tokens: 10_000,
        total_input_tokens: 30_000,
        cache_read_tokens: 7500,
        cache_hit: true,
        read_ratio_band: "75_100",
      },
      "APAC",
    );
    assert.equal(rawWithMatching.cache_hit, true);
    assert.equal(rawWithMatching.read_ratio_band, "75_100");

    const tokens = {
      previous_total_input_tokens: 10_000,
      total_input_tokens: 30_000,
      cache_read_tokens: 5000,
    };
    const badTokenCases: Array<[Record<string, unknown>, RegExp]> = [
      [
        { ...tokens, previous_total_input_tokens: 4100 },
        / previous_total_input_tokens: must be an integer greater than or equal to 4101$/,
      ],
      [
        { ...tokens, total_input_tokens: 0 },
        / total_input_tokens: must be a positive integer$/,
      ],
      [
        { ...tokens, total_input_tokens: -1 },
        / total_input_tokens: must be a positive integer$/,
      ],
      [
        { ...tokens, previous_total_input_tokens: 5000.5 },
        / previous_total_input_tokens: must be an integer greater than or equal to 4101$/,
      ],
      [
        { ...tokens, cache_read_tokens: -1 },
        / cache_read_tokens: must be a non-negative integer$/,
      ],
      [
        { ...tokens, input_tokens: 500 },
        / unknown: fields that are not part of an observation are not allowed$/,
      ],
      [
        { ...tokens, cache_hit: true },
        / cache_hit: must be consistent with the token counts$/,
      ],
      [
        { ...tokens, read_ratio_band: "50_75" },
        / read_ratio_band: must be consistent with the token counts$/,
      ],
      [{}, / cache_hit: is required unless /],
    ];
    for (const [fields, message] of badTokenCases) {
      assert.throws(
        () =>
          validateObservationInput(
            { model: "gpt-5", gap_seconds: 60, ...fields },
            "APAC",
          ),
        (err) =>
          err instanceof ValidationError &&
          err.status === 400 &&
          message.test(err.message),
        JSON.stringify(fields),
      );
    }

    // Batch / single exclusivity and bounds (1..64)
    assert.equal(MAX_BATCH_OBSERVATIONS, 64);
    assert.throws(
      () => validateObservationRequestBody({}, "APAC"),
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
          "APAC",
        ),
      ValidationError,
    );
    assert.throws(
      () => validateObservationRequestBody({ observations: [] }, "APAC"),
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
          "APAC",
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
          "APAC",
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
          "APAC",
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
        makeResponse(1, baseEpoch, "gemini-4-neon-medium", 10000, 0),
        // hit (75_100)
        makeResponse(2, baseEpoch + 60, "gemini-4-neon-medium", 2000, 8000),
        // miss (50% exact -> 25_50)
        makeResponse(3, baseEpoch + 120, "gemini-4-neon-medium", 5000, 5000),
        // miss (1_25)
        makeResponse(4, baseEpoch + 180, "gemini-4-neon-medium", 9000, 1000),
      ],
      settingsChangeSteps: [],
      truncated: false,
      regenerated: false,
    };
    const earlierExtracted = evaluateTranscriptPairs(earlierScan, {
      cursor: null,
      currentSettingsHash: settingsHash,
      nowEpoch: baseEpoch + 200,
    });
    assert.equal(earlierExtracted.observations.length, 3);

    const recentScanPart1 = {
      responses: [
        makeResponse(1, baseEpoch + 10_000, "gemini-4-neon-medium", 10000, 0),
        // hit (5001/10000 -> 50_75)
        makeResponse(2, baseEpoch + 10_060, "gemini-4-neon-medium", 4999, 5001),
        // hit (75_100)
        makeResponse(3, baseEpoch + 10_120, "gemini-4-neon-medium", 1000, 9000),
        // miss (0)
        makeResponse(4, baseEpoch + 10_180, "gemini-4-neon-medium", 10000, 0),
      ],
      settingsChangeSteps: [],
      truncated: false,
      regenerated: false,
    };
    const recentExtractedPart1 = evaluateTranscriptPairs(recentScanPart1, {
      cursor: null,
      currentSettingsHash: settingsHash,
      nowEpoch: baseEpoch + 10_200,
    });
    assert.equal(recentExtractedPart1.observations.length, 3);

    const recentScanPart2 = {
      responses: [
        makeResponse(4, baseEpoch + 10_180, "gemini-4-neon-medium", 10000, 0),
        // hit at exact 3600s -> gap_minute=59 (recent-only)
        makeResponse(5, baseEpoch + 13_780, "gemini-4-neon-medium", 1000, 9000),
      ],
      settingsChangeSteps: [],
      truncated: false,
      regenerated: false,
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
      "EUR",
    );
    const wrapSlot = recordRingObservation(
      slots,
      staleWrapObs,
      (currentMinute - RING_SLOT_COUNT) * 60,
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
      "NAM",
    );
    recordRingObservation(slots, staleOldObs, (currentMinute - 61) * 60);

    // Record earlier half observations from Stage 1 (APAC, agy-cli)
    for (const rawObs of earlierExtracted.observations) {
      const normalized = validateObservationInput(rawObs, "APAC");
      recordRingObservation(slots, normalized, earlierMinute * 60);
    }

    // Record recent half observations from Stage 1 (APAC, agy-cli)
    for (const rawObs of recentObservations) {
      const normalized = validateObservationInput(rawObs, "APAC");
      recordRingObservation(slots, normalized, recentMinute * 60);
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
      "APAC",
    );
    const currentSlot = recordRingObservation(
      slots,
      secondRouteObs,
      currentMinute * 60,
    );
    assert.equal(currentSlot, wrapSlot);

    const snapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(undefined, "APAC"),
      "APAC",
      nowMs,
      { minSeriesSamples: 1 },
    );

    // POST { observation, query } snapshot and GET /api/v1/weather snapshot must share identical schema and output
    const getDefaultSnapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromSearchParams(new URLSearchParams(), "APAC"),
      "APAC",
      nowMs,
      { minSeriesSamples: 1 },
    );
    assert.deepEqual(snapshot, getDefaultSnapshot);

    const postFilteredQuery = validateWeatherQueryFromJson(
      {
        resolution_minutes: 5,
        window_minutes: 30,
        model: "gemini-4-neon-medium",
        region: "APAC",
        route: "agy-cli",
      },
      "APAC",
    );
    const getFilteredQuery = validateWeatherQueryFromSearchParams(
      new URLSearchParams({
        resolution_minutes: "5",
        window_minutes: "30",
        model: "gemini-4-neon-medium",
        region: "APAC",
        route: "agy-cli",
      }),
      "APAC",
    );
    assert.deepEqual(postFilteredQuery, getFilteredQuery);
    const postFilteredSnapshot = buildWeatherSnapshot(
      slots,
      postFilteredQuery,
      "APAC",
      nowMs,
      { minSeriesSamples: 1 },
    );
    const getFilteredSnapshot = buildWeatherSnapshot(
      slots,
      getFilteredQuery,
      "APAC",
      nowMs,
      { minSeriesSamples: 1 },
    );
    assert.deepEqual(postFilteredSnapshot, getFilteredSnapshot);
    assert.deepEqual(Object.keys(postFilteredSnapshot), Object.keys(snapshot));

    // Default MIN_PUBLIC_SERIES_SAMPLES=1 includes 1-sample route ("custom-harness") immediately,
    // while explicit minSeriesSamples=3 override hides unestablished <3 route consistently.
    const defaultPublicSnapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(undefined, "APAC"),
      "APAC",
      nowMs,
    );
    assert.deepEqual(defaultPublicSnapshot, snapshot);

    const threshold3Snapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(undefined, "APAC"),
      "APAC",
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

    // The threshold applies to the model+route pair, even when its model and its route each reach it
    const pairSlots = createEmptyRingSlots();
    for (const [model, route] of [
      ["model-a", "route-a"],
      ["model-a", "route-a"],
      ["model-a", "route-b"],
      ["model-b", "route-b"],
      ["model-b", "route-b"],
    ]) {
      recordRingObservation(
        pairSlots,
        validateObservationInput(
          { model, route, gap_seconds: 60, cache_hit: route === "route-a" },
          "APAC",
        ),
        currentMinute * 60,
      );
    }
    const pairSnapshot = (minSeriesSamples: number, query = {}) =>
      buildWeatherSnapshot(
        pairSlots,
        validateWeatherQueryFromJson(query, "APAC"),
        "APAC",
        nowMs,
        { minSeriesSamples },
      );
    const pairs2 = pairSnapshot(2);
    assert.deepEqual(
      pairs2.series.map((s) => [s.model, s.route, s.total_samples]),
      [
        ["model-a", "route-a", 2],
        ["model-b", "route-b", 2],
      ],
    );
    assert.equal(pairs2.total_samples, 4);
    assert.equal(pairSnapshot(2, { gap_seconds: 60 }).gap_hit_rate, 0.5);
    assert.equal(pairSnapshot(2, { route: "route-b" }).total_samples, 2);
    assert.equal(pairSnapshot(1).total_samples, 5);
    assert.deepEqual(pairSnapshot(3).available_models, []);

    // 100% and 0% are shown only when every observation is a hit or a miss
    for (const [hits, total, text] of [
      [199, 200, "99%"],
      [1, 201, "1%"],
      [19_999, 20_000, "99%"],
      [1, 20_001, "1%"],
      [200, 200, "100%"],
      [0, 200, "0%"],
      [1, 2, "50%"],
      [0, 0, "—"],
    ] as const) {
      assert.equal(formatHitRatePercent(hits, total), text);
    }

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
      validateWeatherQueryFromJson({ gap_seconds: 60 }, "APAC"),
      "APAC",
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
    // Without gap_seconds there is no single rate, however many samples exist
    assert.equal(snapshot.gap_hit_rate, null);
    assert.equal(snapshot.gap_trend_delta, null);
    // [0, 300) merges both routes: 4/7 hits, earlier 1/3, recent 3/4 -> delta = 0.41666...
    const gapSnapshot = buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(
        { resolution_minutes: 5, gap_seconds: 60 },
        "APAC",
      ),
      "APAC",
      nowMs,
    );
    assert.equal(gapSnapshot.total_samples, 7);
    assert.equal(gapSnapshot.gap_hit_rate, 0.5714);
    assert.equal(gapSnapshot.gap_trend_delta, 0.4167);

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

  it("narrows aggregation to the single elapsed-time bucket containing gap_seconds", () => {
    const slots = createEmptyRingSlots();
    const currentMinute = 30_000_000;
    const nowMs = currentMinute * 60_000;
    const record = (
      model: string,
      gap_seconds: number,
      cache_hit: boolean,
      minutesAgo: number,
    ) =>
      recordRingObservation(
        slots,
        validateObservationInput({ model, gap_seconds, cache_hit }, "APAC"),
        (currentMinute - minutesAgo) * 60,
      );
    // [0, 300): earlier 0/1, recent 1/1
    record("gpt-5", 0, false, 40);
    record("gpt-5", 299, true, 5);
    // [300, 600): earlier 1/1, recent 1/3
    record("gpt-5", 300, true, 40);
    record("gpt-5", 420, true, 5);
    record("gpt-5", 420, false, 5);
    record("gpt-5", 599, false, 5);
    // last bucket: recent 1/1
    record("gpt-5", 3600, true, 5);
    // another model, observed only in [0, 300)
    record("claude-opus-4", 0, true, 5);

    const snapshotFor = (
      gap: number | null,
      resolution: number,
      model?: string,
      minSeriesSamples = 1,
    ) => {
      const params = new URLSearchParams({
        resolution_minutes: String(resolution),
      });
      if (gap !== null) params.set("gap_seconds", String(gap));
      if (model !== undefined) params.set("model", model);
      const getQuery = validateWeatherQueryFromSearchParams(params, "APAC");
      assert.deepEqual(
        validateWeatherQueryFromJson(
          {
            resolution_minutes: resolution,
            ...(gap === null ? {} : { gap_seconds: gap }),
            ...(model === undefined ? {} : { model }),
          },
          "APAC",
        ),
        getQuery,
      );
      return buildWeatherSnapshot(slots, getQuery, "APAC", nowMs, {
        minSeriesSamples,
      });
    };

    const cases: Array<
      [number, number, [number, number], number, number, number | null]
    > = [
      // gap, resolution, bucket, total, hit rate, trend
      [0, 5, [0, 300], 2, 0.5, 1],
      [299, 5, [0, 300], 2, 0.5, 1],
      [300, 5, [300, 600], 4, 0.5, -0.6667],
      [420, 5, [300, 600], 4, 0.5, -0.6667],
      [3600, 5, [3300, 3600], 1, 1, null],
      [420, 1, [420, 480], 2, 0.5, null],
      [3600, 1, [3540, 3600], 1, 1, null],
      // 60 is not divisible by 7: the last bucket is the 4-minute remainder
      [3600, 7, [3360, 3600], 1, 1, null],
    ];
    for (const [gap, resolution, bucket, total, hitRate, trend] of cases) {
      const snap = snapshotFor(gap, resolution, "gpt-5");
      assert.equal(snap.filters.gap_seconds, gap);
      assert.deepEqual(snap.filters.gap_bucket_seconds, bucket);
      assert.equal(snap.total_samples, total);
      assert.equal(snap.gap_hit_rate, hitRate);
      assert.equal(snap.gap_trend_delta, trend);
      assert.equal(snap.series.length, 1);
      assert.equal(snap.series[0]?.total_samples, total);
      // Exactly the matching bucket of the unfiltered snapshot, unchanged
      const unfiltered = snapshotFor(null, resolution, "gpt-5");
      assert.deepEqual(
        snap.series[0]?.buckets,
        unfiltered.series[0]?.buckets.filter(
          (b) =>
            b.gap_min_seconds === bucket[0] && b.gap_max_seconds === bucket[1],
        ),
      );
      assert.equal(snap.series[0]?.buckets.length, 1);
    }

    const all = snapshotFor(null, 5);
    assert.equal(all.filters.gap_seconds, null);
    assert.equal(all.filters.gap_bucket_seconds, null);
    assert.equal(all.total_samples, 8);
    assert.equal(all.gap_hit_rate, null);
    assert.equal(all.gap_trend_delta, null);

    // Without a model filter, only series observed in the bucket remain; available_* stay unfiltered
    const lateOnly = snapshotFor(420, 5);
    assert.deepEqual(
      lateOnly.series.map((entry) => entry.model),
      ["gpt-5"],
    );
    assert.deepEqual(lateOnly.available_models, all.available_models);

    // The minimum-sample check counts every elapsed time, not only the selected bucket
    assert.equal(snapshotFor(3600, 5, "gpt-5", 3).total_samples, 1);

    // Unobserved bucket: empty values, never another bucket's numbers
    const empty = snapshotFor(1200, 5, "gpt-5");
    assert.deepEqual(empty, {
      ...all,
      filters: {
        ...all.filters,
        model: "gpt-5",
        gap_seconds: 1200,
        gap_bucket_seconds: [1200, 1500],
      },
      total_samples: 0,
      gap_hit_rate: null,
      gap_trend_delta: null,
      series: [],
    });

    // The Web parser accepts both forms and requires both fields
    for (const snap of [all, empty]) {
      assert.deepEqual(parseWeatherSnapshot(snap), snap);
    }
    const { gap_bucket_seconds: _omitted, ...withoutBucket } = empty.filters;
    assert.throws(() =>
      parseWeatherSnapshot({ ...empty, filters: withoutBucket }),
    );
    const { evicted_samples: _evicted, ...withoutEvicted } = empty;
    assert.throws(() => parseWeatherSnapshot(withoutEvicted));
    for (const caller_region of [undefined, null, "self"]) {
      assert.throws(() => parseWeatherSnapshot({ ...empty, caller_region }));
    }
  });

  it("enforces single edge cache, client rate limits, CORS/413/400, cardinality protection, durable accepted writes, corruption recovery, and JSON 500", async () => {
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
    function createMockDoState(options?: {
      throwOnSql?: boolean;
      throwOnWrite?: boolean;
      throwOnCircuitWrite?: boolean;
    }) {
      const ringRows = new Map<number, StoredRingRow>();
      let circuitRow: StoredCircuitRow | null = null;
      const tables = new Set<string>();

      const sql = {
        exec(query: string, ...bindings: unknown[]) {
          if (options?.throwOnSql) {
            throw new Error("simulated sqlite failure");
          }
          const q = query.trim();
          if (q.startsWith("SELECT name FROM sqlite_master")) {
            return { toArray: () => Array.from(tables, (name) => ({ name })) };
          }
          if (options?.throwOnWrite && !q.startsWith("SELECT")) {
            throw new Error("simulated sqlite write failure");
          }
          if (q.startsWith("CREATE TABLE")) {
            tables.add(/IF NOT EXISTS (\w+)/.exec(q)?.[1] ?? assert.fail(q));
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
          if (q.startsWith("INSERT OR REPLACE INTO circuit_state")) {
            if (options?.throwOnCircuitWrite) {
              throw new Error("simulated sqlite write failure");
            }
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
          transactionSync<T>(callback: () => T): T {
            const savedRingRows = new Map(ringRows);
            const savedCircuitRow = circuitRow;
            try {
              return callback();
            } catch (err) {
              ringRows.clear();
              for (const [slot, row] of savedRingRows) {
                ringRows.set(slot, row);
              }
              circuitRow = savedCircuitRow;
              throw err;
            }
          },
        },
      } as unknown as DurableObjectState;

      return {
        state,
        ringRows,
        getCircuitRow: () => circuitRow,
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
          "APAC",
        );

      // Model LFU: model-a (4 samples at m), model-b (3 samples at m-2), model-c (3 samples at m-5), model-d (3 samples at m-5)
      // At maxActiveModels=3: seed a (4), b (3 at m-2), c (3 at m-5) -> adding d evicts c (tie on 3 samples, older lastMinute m-5)
      for (let i = 0; i < 4; i += 1) {
        recordRingObservation(slots, makeObs("model-a", "route-a"), m * 60, {
          maxActiveModels: 3,
        });
      }
      for (let i = 0; i < 3; i += 1) {
        recordRingObservation(
          slots,
          makeObs("model-b", "route-a"),
          (m - 2) * 60,
          {
            maxActiveModels: 3,
          },
        );
        recordRingObservation(
          slots,
          makeObs("model-c", "route-a"),
          (m - 5) * 60,
          {
            maxActiveModels: 3,
          },
        );
      }
      recordRingObservation(slots, makeObs("model-d", "route-a"), m * 60, {
        maxActiveModels: 3,
      });
      const afterModelEvict = buildWeatherSnapshot(
        slots,
        validateWeatherQueryFromJson(undefined, "APAC"),
        "APAC",
        m * 60_000,
      );
      assert.deepEqual(afterModelEvict.available_models, [
        "model-a",
        "model-b",
        "model-d",
      ]);

      // Tie-break by lexicographical order when both total and lastMinute match
      const tieSlots = createEmptyRingSlots();
      recordRingObservation(tieSlots, makeObs("model-z", "route-a"), m * 60, {
        maxActiveModels: 2,
      });
      recordRingObservation(tieSlots, makeObs("model-a", "route-a"), m * 60, {
        maxActiveModels: 2,
      });
      recordRingObservation(tieSlots, makeObs("model-m", "route-a"), m * 60, {
        maxActiveModels: 2,
      });
      const afterLexEvict = buildWeatherSnapshot(
        tieSlots,
        validateWeatherQueryFromJson(undefined, "APAC"),
        "APAC",
        m * 60_000,
      );
      assert.deepEqual(afterLexEvict.available_models, ["model-m", "model-z"]);

      // Route LFU eviction when MAX_ACTIVE_ROUTES is full
      const routeSlots = createEmptyRingSlots();
      for (let i = 0; i < 3; i += 1) {
        recordRingObservation(
          routeSlots,
          makeObs("model-a", "route-hot"),
          m * 60,
          {
            maxActiveRoutes: 2,
          },
        );
      }
      recordRingObservation(
        routeSlots,
        makeObs("model-a", "route-cold"),
        (m - 1) * 60,
        { maxActiveRoutes: 2 },
      );
      recordRingObservation(
        routeSlots,
        makeObs("model-a", "route-new"),
        m * 60,
        {
          maxActiveRoutes: 2,
        },
      );
      const afterRouteEvict = buildWeatherSnapshot(
        routeSlots,
        validateWeatherQueryFromJson(undefined, "APAC"),
        "APAC",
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
        (m - 1) * 60,
        {
          maxKeysPerSlot: 2,
        },
      );
      recordRingObservation(
        keySlots,
        makeObs("model-a", "route-a", 60),
        (m - 1) * 60,
        {
          maxKeysPerSlot: 2,
        },
      );
      recordRingObservation(
        keySlots,
        makeObs("model-a", "route-a", 60),
        m * 60,
        {
          maxKeysPerSlot: 2,
        },
      );
      recordRingObservation(
        keySlots,
        makeObs("model-a", "route-a", 120),
        m * 60,
        {
          maxKeysPerSlot: 2,
        },
      );
      // 3rd key in same slot evicts gap=120 (total 1) and keeps gap=60 (total 3)
      const mutatedSlotIdx = recordRingObservation(
        keySlots,
        makeObs("model-a", "route-a", 180),
        m * 60,
        { maxKeysPerSlot: 2 },
      );
      const slotCounts = keySlots[mutatedSlotIdx]?.counts ?? {};
      assert.equal(Object.keys(slotCounts).length, 2);
      assert.ok("model-a|APAC|route-a|1" in slotCounts);
      assert.ok("model-a|APAC|route-a|3" in slotCounts);
      assert.ok(!("model-a|APAC|route-a|2" in slotCounts));
    }

    // 2. Worker + DO end-to-end: security headers, browser POST blocking, CORS, batch/minimal/raw POST,
    //    413 (16 KiB), 415, 403, single edge cache, durable writes, IPv6 /64 rate limit, write-only circuit breaker
    assert.equal(MAX_POST_BODY_BYTES, 16384);
    assert.equal(POST_OBSERVATIONS_LIMIT, 40);
    assert.equal(DAILY_WRITE_CAP, 90_000);
    assert.equal(MONTHLY_WRITE_CAP, 27_000_000);

    const assertApiHeaders = (res: Response) => {
      assert.equal(
        res.headers.get("Content-Security-Policy"),
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(res.headers.get("X-Frame-Options"), "DENY");
      assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
      assert.equal(res.headers.get(CLIENT_VERSION_HEADER), packageJson.version);
      if (
        res.status !== 204 &&
        res.headers.has("Access-Control-Allow-Origin")
      ) {
        assert.equal(
          res.headers.get("Access-Control-Expose-Headers"),
          res.headers.has("Retry-After")
            ? `Retry-After, ${CLIENT_VERSION_HEADER}`
            : CLIENT_VERSION_HEADER,
        );
      }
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
      assertApiHeaders(optRes);
    }
    assert.equal(getDoFetchCount(), 0);

    // Health + 404 + 405 all carry read CORS + security headers
    const healthRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/health"),
      env,
    );
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("Access-Control-Allow-Origin"), "*");
    assertApiHeaders(healthRes);

    const unknownApiRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/nope"),
      env,
    );
    assert.equal(unknownApiRes.status, 404);
    assert.equal(unknownApiRes.headers.get("Access-Control-Allow-Origin"), "*");
    assertApiHeaders(unknownApiRes);

    const badMethodRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", { method: "POST" }),
      env,
    );
    assert.equal(badMethodRes.status, 405);
    assert.equal(badMethodRes.headers.get("Access-Control-Allow-Origin"), "*");
    assertApiHeaders(badMethodRes);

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
    assertApiHeaders(res415Missing);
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
    assertApiHeaders(res415Text);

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
    assertApiHeaders(res403Origin);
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
    assertApiHeaders(res403CrossSite);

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
    assertApiHeaders(res413Header);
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
    assertApiHeaders(res413Actual);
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
    assertApiHeaders(res400Top);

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

    // Every invalid field of every observation is listed; nothing submitted is echoed
    const marker = "leak-MARKER/7";
    const post400 = async (body: string, ip = "198.51.100.61") => {
      const res = await worker.fetch(
        new Request("https://embercline.test/api/v1/observations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": ip,
          },
          body,
        }),
        env,
      );
      const text = await res.text();
      assert.equal(res.status, 400, text);
      assert.doesNotMatch(text, /MARKER|98765/);
      const parsed = JSON.parse(text) as InvalidObservationsBody;
      assert.deepEqual(Object.keys(parsed), ["error", "message", "errors"]);
      assert.equal(parsed.error, "invalid_request");
      return parsed;
    };
    const valid = { model: "gpt-5", gap_seconds: 60, cache_hit: true };
    const modelReason = "must match /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/";
    const secondsReason = "must be an integer between 0 and 3600";
    const unknownReason =
      "fields that are not part of an observation are not allowed";
    const togetherReason =
      "is required: previous_total_input_tokens, total_input_tokens, and cache_read_tokens must be provided together";
    const tokens = {
      previous_total_input_tokens: 9000,
      total_input_tokens: 10_000,
      cache_read_tokens: 8000,
    };
    const mixed = await post400(
      JSON.stringify({
        observations: [
          valid,
          { ...valid, model: marker, gap_seconds: 98765 },
          valid,
          marker,
          {
            ...valid,
            [marker]: 1,
            [`${marker}2`]: 1,
            route: marker,
            age_seconds: 98765,
            cache_hit: marker,
            read_ratio_band: marker,
          },
          { ...valid, ...tokens, cache_read_tokens: 98765 },
          { model: "gpt-5", gap_seconds: 60, total_input_tokens: -98765 },
          {
            ...valid,
            ...tokens,
            cache_read_tokens: 0,
            read_ratio_band: "75_100",
          },
          { ...valid, read_ratio_band: "0" },
          { model: "gpt-5", gap_seconds: 60 },
          valid,
          { ...valid, ...tokens, previous_total_input_tokens: 98765 },
          { ...valid, ...tokens, previous_total_input_tokens: undefined },
          { ...valid, ...tokens, total_input_tokens: undefined },
          { ...valid, ...tokens, cache_read_tokens: undefined },
          { ...valid, ...tokens, previous_total_input_tokens: 4100 },
        ],
      }),
    );
    assert.deepEqual(
      mixed.errors.map((e) => [e.index, e.field, e.reason]),
      [
        [1, "model", modelReason],
        [1, "gap_seconds", secondsReason],
        [3, "observation", "must be a JSON object"],
        [4, "unknown", unknownReason],
        [4, "route", "must match /^[a-z0-9][a-z0-9._-]{1,31}$/"],
        [4, "age_seconds", secondsReason],
        [4, "cache_hit", "must be a boolean"],
        [4, "read_ratio_band", "must be one of: 0, 1_25, 25_50, 50_75, 75_100"],
        [5, "cache_read_tokens", "must not exceed total_input_tokens"],
        [6, "previous_total_input_tokens", togetherReason],
        [6, "total_input_tokens", "must be a positive integer"],
        [6, "cache_read_tokens", togetherReason],
        [7, "cache_hit", "must be consistent with the token counts"],
        [7, "read_ratio_band", "must be consistent with the token counts"],
        [8, "read_ratio_band", "must be consistent with cache_hit"],
        [
          9,
          "cache_hit",
          "is required unless previous_total_input_tokens, total_input_tokens, and cache_read_tokens are provided",
        ],
        [
          11,
          "total_input_tokens",
          "must not be less than previous_total_input_tokens",
        ],
        [11, "cache_hit", "must be consistent with the token counts"],
        [12, "previous_total_input_tokens", togetherReason],
        [13, "total_input_tokens", togetherReason],
        [14, "cache_read_tokens", togetherReason],
        [
          15,
          "previous_total_input_tokens",
          "must be an integer greater than or equal to 4101",
        ],
      ],
    );
    assert.equal(
      mixed.message,
      `Invalid observations: 13 of 16. First: index 1, model: ${modelReason}`,
    );
    const singleInvalid = await post400(
      JSON.stringify({ observation: { ...valid, [marker]: marker } }),
    );
    assert.deepEqual(singleInvalid.errors, [
      { index: 0, field: "unknown", reason: unknownReason },
    ]);

    // Anything outside the observations is checked first and leaves errors empty
    const invalidItem = { ...valid, gap_seconds: 98765 };
    for (const [body, message] of [
      [`{"${marker}`, /valid JSON/],
      ["[]", /^Request body must be a JSON object$/],
      [{ observation: invalidItem, [marker]: 1 }, /unknown field/],
      [{ observation: valid, observations: [invalidItem] }, /exactly one/],
      [{}, /exactly one/],
      [{ observations: marker }, /JSON array/],
      [{ observations: [] }, /between 1 and 64/],
      [{ observations: Array(65).fill(invalidItem) }, /between 1 and 64/],
      [{ observation: invalidItem, dry_run: marker }, /^dry_run /],
      [
        { observation: invalidItem, query: { resolution: 5 } },
        /^unknown query field "resolution"; /,
      ],
      [{ observation: invalidItem, query: { model: marker } }, /^model /],
      [{ observation: invalidItem, query: { route: marker } }, /^route /],
    ] as Array<[string | Record<string, unknown>, RegExp]>) {
      const rejected = await post400(
        typeof body === "string" ? body : JSON.stringify(body),
      );
      assert.deepEqual(rejected.errors, []);
      assert.match(rejected.message, message);
    }
    const badIp = await post400(
      JSON.stringify({ observation: invalidItem }),
      "2001:db8::bad::1",
    );
    assert.deepEqual(badIp.errors, []);
    assert.equal(getDoFetchCount(), 0);

    const res400Get = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather?resolution=5"),
      env,
    );
    assert.equal(res400Get.status, 400);
    assert.equal(res400Get.headers.get("Access-Control-Allow-Origin"), "*");
    assertApiHeaders(res400Get);
    assert.equal(getDoFetchCount(), 0);

    // Seed observations using minimal 3-field, raw tokens, batch, and with/without query
    // Every accepted POST commits its slot row and circuit_state before the response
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
      assertApiHeaders(res);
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

    // 2nd POST: batch of 5 observations (mix of raw tokens & explicit route) in 1 DO call, without query
    const batchRes = await postPayload({
      observations: [
        {
          model: "gpt-5-high",
          route: "agy-cli",
          gap_seconds: 60,
          previous_total_input_tokens: 10_000,
          total_input_tokens: 30_000,
          cache_read_tokens: 8000,
        },
        {
          model: "gpt-5-high",
          route: "agy-cli",
          gap_seconds: 120,
          previous_total_input_tokens: 10_000,
          total_input_tokens: 30_000,
          cache_read_tokens: 5000, // exact 50% -> miss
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
          previous_total_input_tokens: 10_000,
          total_input_tokens: 30_000,
          cache_read_tokens: 5001, // >50% -> hit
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

    // Drop the DO without any teardown: a brand-new DO on the same SQLite holds all 7 observations and 6 counted rows
    assert.equal(mockStorage.getCircuitRow()?.daily_count, 6);
    assert.equal(mockStorage.getCircuitRow()?.monthly_count, 6);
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
    assertApiHeaders(getAllRes);
    assert.equal(getAllRes.headers.get("Cache-Control"), "private, max-age=20");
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
        "https://embercline.test/api/v1/weather?model=gpt-5-low&route=agy-cli&resolution_minutes=5",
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
        "https://embercline.test/api/v1/weather?model=claude-opus-4&window_minutes=30",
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
    assertApiHeaders(malformedPostRes);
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
    assertApiHeaders(malformedGetRes);
    assert.equal(getDoFetchCount(), malformedIpDoBefore);

    // Rate limits: consume limit - 1 on the shared limiter with the worker's scope and client key,
    // then the worker accepts exactly one more request and rejects the next one.
    const consumeAllButOne = async (
      limiter: ClientRateLimiter,
      scope: string,
      limit: number,
      ipAt: (i: number) => string,
    ) => {
      // Every request has the same scope and client key, so the same bytes are hashed only once
      const { subtle } = crypto;
      const digests = new Map<string, Promise<ArrayBuffer>>();
      Object.defineProperty(subtle, "digest", {
        configurable: true,
        value: (algorithm: string, data: Uint8Array<ArrayBuffer>) => {
          const key = `${algorithm}:${Buffer.from(data).toString("latin1")}`;
          let digest = digests.get(key);
          if (digest === undefined) {
            digest = SubtleCrypto.prototype.digest.call(
              subtle,
              algorithm,
              data,
            );
            digests.set(key, digest);
          }
          return digest;
        },
      });
      try {
        for (let i = 0; i < limit - 1; i += 1) {
          const check = await limiter.check(
            scope,
            normalizeClientIp(ipAt(i)),
            limit,
            clockMs,
          );
          assert.equal(check.allowed, true);
        }
      } finally {
        Reflect.deleteProperty(subtle, "digest");
      }
      assert.equal(digests.size, 1);
    };
    const postFrom = (ip: string) =>
      worker.fetch(
        new Request("https://embercline.test/api/v1/observations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": ip,
          },
          body: JSON.stringify({
            observation: { model: "gpt-5", gap_seconds: 60, cache_hit: true },
          }),
        }),
        env,
      );

    // Rotating low 64 bits within same IPv6 /64 shares the POST_OBSERVATIONS_LIMIT (40) bucket
    const ipv6DoBefore = getDoFetchCount();
    await consumeAllButOne(
      rateLimiter,
      "post:observations",
      POST_OBSERVATIONS_LIMIT,
      (i) => `2001:db8:abcd:0001::${(i + 1).toString(16)}`,
    );
    assert.equal((await postFrom("2001:db8:abcd:0001::ff")).status, 200);
    const ipv6Blocked = await postFrom(
      "2001:db8:abcd:0001:ffff:ffff:ffff:ffff",
    );
    assert.equal(ipv6Blocked.status, 429);
    assert.equal(ipv6Blocked.headers.get("Access-Control-Allow-Origin"), null);
    assertApiHeaders(ipv6Blocked);
    assert.equal(getDoFetchCount(), ipv6DoBefore + 1);

    // Distinct IPv4-mapped IPv6 addresses do NOT collide in the same bucket
    await consumeAllButOne(
      rateLimiter,
      "post:observations",
      POST_OBSERVATIONS_LIMIT,
      () => "::ffff:198.51.100.77",
    );
    assert.equal((await postFrom("::ffff:198.51.100.77")).status, 200);
    // same IPv4 198.51.100.77 in hex
    assert.equal((await postFrom("::ffff:c633:644d")).status, 429);
    assert.equal((await postFrom("::ffff:198.51.100.78")).status, 200);

    // 120 GET / 60s -> 121st returns 429 + Retry-After + CORS Expose-Headers with 0 DO calls
    const rlClientIp = "203.0.113.55";
    const doCallsBeforeRl = getDoFetchCount();
    await consumeAllButOne(
      rateLimiter,
      "get:weather",
      GET_WEATHER_LIMIT,
      () => rlClientIp,
    );
    const rlLastAllowed = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", {
        headers: { "CF-Connecting-IP": rlClientIp },
      }),
      env,
    );
    assert.equal(rlLastAllowed.status, 200);
    const rlBlockedRes = await worker.fetch(
      new Request("https://embercline.test/api/v1/weather", {
        headers: { "CF-Connecting-IP": rlClientIp },
      }),
      env,
    );
    assert.equal(rlBlockedRes.status, 429);
    assert.equal(rlBlockedRes.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(rlBlockedRes.headers.get("Cache-Control"), "no-store");
    assertApiHeaders(rlBlockedRes);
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
        dailyWriteCap: 2,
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

      // 1st POST succeeds (2 rows)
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

      // 2nd POST trips write circuit breaker (4 rows > 2) -> 503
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
      assertApiHeaders(trippedPost);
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
      assertApiHeaders(getMissDuringTrip);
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

    // 4. Corrupt SQLite ring_slots row recovery: corrupt row ignored, valid rows served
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
    const recoveredRing = (await recoveredRes.json()) as { slots: unknown[] };
    assert.equal(recoveredRing.slots.length, mockStorage.ringRows.size - 1);

    // 5. A write whose SQLite commit fails is not accepted and leaves no trace in the aggregate or the write counts
    {
      const faults = { throwOnCircuitWrite: false };
      const faultyStorage = createMockDoState(faults);
      const faultyDo = new EmberclineWeatherDO(faultyStorage.state, undefined, {
        now: () => clockMs,
      });
      const observe = (model: string) =>
        faultyDo.fetch(
          new Request("https://do.internal/observe", {
            method: "POST",
            body: JSON.stringify({
              observations: [
                validateObservationInput(
                  { model, gap_seconds: 60, cache_hit: true },
                  "APAC",
                ),
              ],
              query: null,
            }),
          }),
        );
      const readKeys = async () => {
        const res = await faultyDo.fetch(
          new Request("https://do.internal/internal/ring"),
        );
        assert.equal(res.status, 200);
        const ring = (await res.json()) as {
          slots: Array<{ counts: Record<string, [number, number]> }>;
        };
        return ring.slots.flatMap((slot) =>
          Object.entries(slot.counts).map(([key, pair]) => [
            key.split("|")[0],
            pair[1],
          ]),
        );
      };

      assert.equal((await observe("gpt-5")).status, 200);
      faults.throwOnCircuitWrite = true;
      const rejected = await observe("lost-model");
      assert.equal(rejected.status, 500);
      assert.deepEqual(await rejected.json(), {
        error: "internal_error",
        message: "Internal server error",
      });
      assert.deepEqual(await readKeys(), [["gpt-5", 1]]);

      faults.throwOnCircuitWrite = false;
      assert.equal((await observe("gpt-5")).status, 200);
      assert.deepEqual(await readKeys(), [["gpt-5", 2]]);
      assert.equal(faultyStorage.getCircuitRow()?.daily_count, 4);
      assert.equal(faultyStorage.getCircuitRow()?.monthly_count, 4);
    }

    // 5b. Write caps come from the environment, and GET serves the saved aggregate from a new DO
    //     (including a corrupt row) while every SQLite write fails
    {
      resetEdgeCircuitBreakerMemory();
      const faults = { throwOnWrite: false };
      const capStorage = createMockDoState(faults);
      const newDo = (capEnv?: Env) =>
        new EmberclineWeatherDO(capStorage.state, capEnv, {
          now: () => clockMs,
        });
      const cappedDo = newDo({ EMBERCLINE_DAILY_WRITE_CAP: "4" });
      const observe = async (target: EmberclineWeatherDO) => {
        const observation = {
          model: "gpt-5",
          gap_seconds: 60,
          cache_hit: true,
        };
        const res = await target.fetch(
          new Request("https://do.internal/observe", {
            method: "POST",
            body: JSON.stringify({
              observations: [validateObservationInput(observation, "APAC")],
              query: null,
            }),
          }),
        );
        return res.status;
      };
      assert.equal(await observe(cappedDo), 200);
      assert.equal(await observe(cappedDo), 200);
      assert.equal(await observe(cappedDo), 503);
      clockMs += 24 * 3600 * 1000;
      const monthlyDo = newDo({ EMBERCLINE_MONTHLY_WRITE_CAP: "7" });
      assert.equal(await observe(monthlyDo), 200);
      assert.equal(await observe(monthlyDo), 503);
      for (const name of [
        "EMBERCLINE_DAILY_WRITE_CAP",
        "EMBERCLINE_MONTHLY_WRITE_CAP",
      ]) {
        for (const bad of ["", "0", "-1", "1.5", "1e3", "abc"]) {
          assert.throws(
            () => newDo({ [name]: bad }),
            new RegExp(`${name} must be a positive integer`),
          );
        }
      }

      faults.throwOnWrite = true;
      capStorage.ringRows.set(corruptSlotIdx, {
        slot: corruptSlotIdx,
        minute_epoch: Math.floor(clockMs / 60_000),
        payload: "{not-valid-json",
      });
      const readOnlyWorker = createWorkerHandler({
        now: () => clockMs,
        getCache: () => undefined,
        rateLimiter: new ClientRateLimiter(),
      });
      const readOnlyDo = newDo();
      const readTotal = async () => {
        const res = await readOnlyWorker.fetch(
          new Request("https://embercline.test/api/v1/weather"),
          createEnvForDo(readOnlyDo).env,
        );
        assert.equal(res.status, 200);
        return ((await res.json()) as WeatherSnapshot).total_samples;
      };
      assert.equal(await readTotal(), 1);
      clockMs += 31 * 24 * 3600 * 1000;
      assert.equal(await observe(readOnlyDo), 500);
      clockMs -= 31 * 24 * 3600 * 1000;
      assert.equal(await readTotal(), 1);
      clockMs -= 24 * 3600 * 1000;
    }

    // 5c. Observations count in the minute they occurred, caps count the written rows, and evicted samples
    //     stay with their minute
    {
      const second = Math.floor(clockMs / 1000);
      const minute = Math.floor(second / 60);
      const obs = (fields: Record<string, unknown>) =>
        validateObservationInput(
          { model: "gpt-5", gap_seconds: 60, cache_hit: true, ...fields },
          "APAC",
        );
      const storage = createMockDoState();
      const newDo = (dailyWriteCap: number) =>
        new EmberclineWeatherDO(storage.state, undefined, {
          dailyWriteCap,
          now: () => clockMs,
        });
      const observe = (target: EmberclineWeatherDO, items: unknown[]) =>
        target.fetch(
          new Request("https://do.internal/observe", {
            method: "POST",
            body: JSON.stringify({
              observations: items,
              query: {
                resolution_minutes: 1,
                window_minutes: 60,
              },
            }),
          }),
        );
      const readSlots = async (target: EmberclineWeatherDO) => {
        const res = await target.fetch(
          new Request("https://do.internal/internal/ring"),
        );
        const { slots } = (await res.json()) as {
          slots: Array<{
            minuteEpoch: number;
            counts: Record<string, [number, number]>;
            evictedSamples: number;
          }>;
        };
        return slots
          .map((slot): [number, number, number] => [
            minute - slot.minuteEpoch,
            Object.values(slot.counts).reduce((sum, pair) => sum + pair[1], 0),
            slot.evictedSamples,
          ])
          .sort((a, b) => a[0] - b[0]);
      };

      const agedDo = newDo(9);
      assert.equal((await observe(agedDo, [obs({})])).status, 200);
      const agedRes = await observe(agedDo, [
        obs({ age_seconds: 0 }),
        obs({ age_seconds: 1800, cache_hit: false }),
        obs({ age_seconds: 3600, cache_hit: false }),
        obs({}),
      ]);
      const agedSnapshot = ((await agedRes.json()) as ObservationResponse)
        .snapshot;
      const bucket = agedSnapshot?.series[0]?.buckets[0];
      assert.deepEqual(
        [bucket?.earlier_total, bucket?.recent_total, bucket?.trend_delta],
        [2, 3, 1],
      );
      const agedSlots = [
        [0, 3, 0],
        [30, 1, 0],
        [59, 1, 0],
      ];
      assert.deepEqual(await readSlots(agedDo), agedSlots);
      // 2 rows, then 3 minutes + circuit_state
      assert.equal(storage.getCircuitRow()?.daily_count, 6);

      // 4 more rows would exceed 9: nothing but the tripped circuit_state row is saved
      const overCap = [0, 600, 1200].map((age_seconds) => obs({ age_seconds }));
      assert.equal((await observe(agedDo, overCap)).status, 503);
      assert.equal(storage.getCircuitRow()?.daily_count, 7);
      assert.deepEqual(await readSlots(agedDo), agedSlots);
      assert.deepEqual(await readSlots(newDo(9)), agedSlots);
      assert.equal((await observe(agedDo, [obs({})])).status, 503);
      assert.equal(storage.getCircuitRow()?.daily_count, 7);

      // A row saved without the evicted count is corrupt
      const oldRow = storage.ringRows.get(minute % RING_SLOT_COUNT);
      assert.ok(oldRow);
      const { counts } = JSON.parse(oldRow.payload);
      storage.ringRows.set(oldRow.slot, {
        ...oldRow,
        payload: JSON.stringify({ counts }),
      });
      assert.deepEqual(await readSlots(newDo(9)), agedSlots.slice(1));

      // 65th model, 33rd route, 1,025th key of a minute: accepted = total + evicted, whatever the filters
      const fullRing = (
        size: number,
        fieldsAt: (i: number) => Partial<NormalizedObservation>,
        spread: number,
      ) => {
        const slots = createEmptyRingSlots();
        const base = obs({});
        for (let i = 0; i < size; i += 1) {
          const item = { ...base, ...fieldsAt(i) };
          const slotMinute = minute - (i % spread);
          const index = slotMinute % RING_SLOT_COUNT;
          slots[index] ??= {
            minuteEpoch: slotMinute,
            counts: {},
            evictedSamples: 0,
          };
          slots[index].counts[makeCounterKey(item)] = [1, 1];
        }
        return slots;
      };
      const evictionCases: Array<[ReturnType<typeof fullRing>, number]> = [
        [fullRing(64, (i) => ({ model: `m-${i}` }), 30), 64],
        [fullRing(32, (i) => ({ route: `r-${i}` }), 30), 32],
        [
          fullRing(
            1024,
            (i) => ({
              model: `m-${i % 32}`,
              gap_minute: Math.floor(i / 32),
            }),
            1,
          ),
          1024,
        ],
      ];
      const newKeys = [
        { model: "new-model" },
        { route: "new-route" },
        { model: "m-0", gap_seconds: 2400 },
      ];
      for (const [i, [slots, seeded]] of evictionCases.entries()) {
        recordRingObservation(slots, obs(newKeys[i] ?? {}), second);
        const at = (minutesLater: number, query: Record<string, unknown>) =>
          buildWeatherSnapshot(
            slots,
            validateWeatherQueryFromJson(query, "APAC"),
            "APAC",
            (minute + minutesLater) * 60_000,
          );
        const snap = at(0, {});
        assert.equal(snap.evicted_samples, 1);
        assert.equal(snap.total_samples + snap.evicted_samples, seeded + 1);
        const filtered = at(0, { model: "absent", gap_seconds: 3600 });
        assert.equal(filtered.total_samples, 0);
        assert.equal(filtered.evicted_samples, 1);
        const evictedMinute =
          slots.find((slot) => slot?.evictedSamples === 1)?.minuteEpoch ??
          assert.fail("no evicted samples");
        const leavesAfter = evictedMinute + 60 - minute;
        assert.equal(at(leavesAfter - 1, {}).evicted_samples, 1);
        assert.equal(at(leavesAfter, {}).evicted_samples, 0);
      }
    }

    // 6. dry_run: same validation, rate limit, and response shape as a recorded POST, without calling /observe
    {
      resetEdgeCircuitBreakerMemory();
      cacheStore.clear();
      const dryStorage = createMockDoState();
      const { env: dryEnv, getDoFetchCount: getDryDoCount } = createEnvForDo(
        new EmberclineWeatherDO(dryStorage.state, undefined, {
          now: () => clockMs,
        }),
      );
      const dryLimiter = new ClientRateLimiter();
      const dryWorker = createWorkerHandler({
        now: () => clockMs,
        getCache: () => mockCache,
        rateLimiter: dryLimiter,
      });
      const post = async (
        payload: Record<string, unknown>,
        ip: string,
        continent = "AS",
      ) => {
        const req = new Request("https://embercline.test/api/v1/observations", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": ip,
          },
          body: JSON.stringify(payload),
        });
        Object.defineProperty(req, "cf", { value: { continent } });
        const res = await dryWorker.fetch(req, dryEnv);
        assertApiHeaders(res);
        assert.equal(res.headers.get("Cache-Control"), "no-store");
        return res;
      };
      const postOk = async (payload: Record<string, unknown>) => {
        const res = await post(payload, "198.51.100.10");
        assert.equal(res.status, 200);
        return (await res.json()) as ObservationResponse;
      };

      const single = {
        observation: { model: "GPT-5-high", gap_seconds: 60, cache_hit: true },
      };
      const tokens = {
        observation: {
          model: "gpt-5",
          route: "agy-cli",
          gap_seconds: 3600,
          previous_total_input_tokens: 10_000,
          total_input_tokens: 30_000,
          cache_read_tokens: 5000,
        },
      };
      const batch = {
        observations: [0, 59, 60, 3599, 3600].map((gap_seconds, i) => ({
          model: `gap-model-${i}`,
          gap_seconds,
          previous_total_input_tokens: 4101,
          total_input_tokens: 30_000,
          cache_read_tokens: 2050 + (i % 2),
        })),
      };
      const singleDry = await postOk({ ...single, dry_run: true });
      assert.deepEqual(singleDry, {
        accepted: true,
        recorded: false,
        accepted_count: 1,
        normalized_model: "gpt-5",
        normalized_models: ["gpt-5"],
        region: "APAC",
        interpreted: [
          {
            model: "gpt-5",
            route: "custom",
            region: "APAC",
            gap_seconds: 60,
            gap_bucket_seconds: [60, 120],
            cache_hit: true,
            read_ratio_band: "75_100",
          },
        ],
      });
      const tokensDry = await postOk({ ...tokens, dry_run: true });
      assert.equal(tokensDry.recorded, false);
      assert.deepEqual(tokensDry.interpreted, [
        {
          model: "gpt-5",
          route: "agy-cli",
          region: "APAC",
          gap_seconds: 3600,
          gap_bucket_seconds: [3540, 3600],
          cache_hit: false,
          read_ratio_band: "25_50",
        },
      ]);
      const batchDry = await postOk({ ...batch, dry_run: true });
      assert.equal(batchDry.recorded, false);
      assert.equal(batchDry.accepted_count, 5);
      assert.deepEqual(
        batchDry.interpreted.map((o) => [o.cache_hit, o.read_ratio_band]),
        [0, 1, 0, 1, 0].map((over) =>
          over ? [true, "50_75"] : [false, "25_50"],
        ),
      );
      for (const dry_run of ["true", 1, null]) {
        const res = await post({ ...single, dry_run }, "198.51.100.10");
        assert.equal(res.status, 400);
        assert.equal(
          ((await res.json()) as { error: string }).error,
          "invalid_request",
        );
      }
      assert.equal(getDryDoCount(), 0);

      // Recorded POSTs (dry_run omitted / false) return the same interpretation, and it matches the aggregated buckets
      assert.deepEqual(await postOk(single), { ...singleDry, recorded: true });
      assert.deepEqual(await postOk({ ...batch, dry_run: false }), {
        ...batchDry,
        recorded: true,
      });
      assert.equal(dryStorage.getCircuitRow()?.daily_count, 4);

      // dry_run + query reads the current snapshot through the GET path (ring once, then edge cache)
      const doCallsBeforeQuery = getDryDoCount();
      const unseen = {
        observation: { model: "unseen", gap_seconds: 60, cache_hit: true },
        query: {},
        dry_run: true,
      };
      const queried = await postOk(unseen);
      assert.deepEqual((await postOk(unseen)).snapshot, queried.snapshot);
      assert.equal(getDryDoCount(), doCallsBeforeQuery + 1);
      assert.equal(queried.recorded, false);
      const snapshot = queried.snapshot;
      assert.ok(snapshot);
      assert.equal(snapshot.total_samples, 6);
      assert.equal(snapshot.gap_hit_rate, null);
      assert.equal(snapshot.available_models.includes("unseen"), false);
      for (const item of batchDry.interpreted) {
        const series: WeatherSeries | undefined = snapshot.series.find(
          (entry) => entry.model === item.model,
        );
        assert.deepEqual(
          series?.buckets.map((b) => [b.gap_min_seconds, b.gap_max_seconds]),
          [item.gap_bucket_seconds],
        );
      }
      assert.equal(dryStorage.getCircuitRow()?.daily_count, 4);
      assert.equal(dryStorage.getCircuitRow()?.monthly_count, 4);

      const doCallsBeforeLimit = getDryDoCount();
      await consumeAllButOne(
        dryLimiter,
        "post:observations",
        POST_OBSERVATIONS_LIMIT,
        () => "198.51.100.11",
      );
      const lastAllowed = await post(
        { ...single, dry_run: true },
        "198.51.100.11",
      );
      assert.equal(lastAllowed.status, 200);
      const limited = await post({ ...single, dry_run: true }, "198.51.100.11");
      assert.equal(limited.status, 429);
      assert.equal(getDryDoCount(), doCallsBeforeLimit);

      // gap: recorded POST query, dry_run POST query, and GET agree; one edge cache entry serves every gap
      const gapQuery = {
        ...single,
        query: {
          model: "gpt-5",
          resolution_minutes: 5,
          window_minutes: 60,
          gap_seconds: 60,
        },
      };
      const fromRecorded = (await postOk(gapQuery)).snapshot;
      assert.ok(fromRecorded);
      assert.equal(fromRecorded.total_samples, 2);
      assert.equal(typeof fromRecorded.gap_hit_rate, "number");
      assert.deepEqual(fromRecorded.filters.gap_bucket_seconds, [0, 300]);
      cacheStore.clear();
      const getWeather = (search: string, continent = "AS") => {
        const req = new Request(
          `https://embercline.test/api/v1/weather?${search}`,
          { headers: { "CF-Connecting-IP": "198.51.100.12" } },
        );
        Object.defineProperty(req, "cf", { value: { continent } });
        return dryWorker.fetch(req, dryEnv);
      };
      const doCallsBeforeGap = getDryDoCount();
      const fromGet = await getWeather(
        "model=gpt-5&resolution_minutes=5&window_minutes=60&gap_seconds=60",
      );
      assert.equal(fromGet.status, 200);
      assert.deepEqual(await fromGet.json(), fromRecorded);
      assert.deepEqual(
        (await postOk({ ...gapQuery, dry_run: true })).snapshot,
        fromRecorded,
      );
      assert.equal((await getWeather("gap_seconds=3600")).status, 200);
      assert.equal(getDryDoCount(), doCallsBeforeGap + 1);
      assert.deepEqual([...cacheStore.keys()], [RING_EDGE_CACHE_URL]);

      for (const gap of ["-1", "3601", "1.5", "abc", ""]) {
        const res = await getWeather(`gap_seconds=${gap}`);
        assert.equal(res.status, 400);
        assert.equal(
          ((await res.json()) as { error: string }).error,
          "invalid_request",
        );
      }
      for (const age_seconds of [-1, 3601, 1.5, null, "0"]) {
        const res = await post(
          { observation: { ...single.observation, age_seconds } },
          "198.51.100.12",
        );
        assert.equal(res.status, 400);
      }
      for (const gap_seconds of [-1, 3601, 1.5, "420", null]) {
        const res = await post(
          { ...single, query: { gap_seconds } },
          "198.51.100.12",
        );
        assert.equal(res.status, 400);
        assert.equal(
          ((await res.json()) as { error: string }).error,
          "invalid_request",
        );
      }
      assert.equal(getDryDoCount(), doCallsBeforeGap + 1);

      // region=self resolves to the caller's region on GET and on POST queries; caller_region is always returned
      const rowsBeforeRegion = dryStorage.getCircuitRow()?.daily_count ?? 0;
      const regions = [
        ["NA", "NAM"],
        ["EU", "EUR"],
        ["OC", "APAC"],
        ["AF", "OTHER"],
      ] as const;
      for (const [continent, region] of regions) {
        for (const dry_run of [false, true]) {
          for (const query of [{ region: "self" }, {}]) {
            const res = await post(
              { ...single, query, dry_run },
              "198.51.100.13",
              continent,
            );
            assert.equal(res.status, 200);
            const { snapshot: snap } =
              (await res.json()) as ObservationResponse;
            assert.equal(snap?.caller_region, region);
            assert.equal(
              snap?.filters.region,
              "region" in query ? region : null,
            );
          }
        }
      }
      // 2 recorded POSTs per region, 1 slot row + 1 circuit_state row each
      assert.equal(
        dryStorage.getCircuitRow()?.daily_count,
        rowsBeforeRegion + regions.length * 2 * 2,
      );

      // Callers from different regions get their own results from one cached ring
      cacheStore.clear();
      const doCallsBeforeRegion = getDryDoCount();
      for (const [continent, region] of regions) {
        for (const search of ["region=self", ""]) {
          const res = await getWeather(search, continent);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get("Cache-Control"), "private, max-age=20");
          const snap = (await res.json()) as WeatherSnapshot;
          assert.equal(snap.caller_region, region);
          assert.equal(snap.filters.region, search === "" ? null : region);
          if (search !== "") {
            assert.deepEqual(
              [...new Set(snap.series.map((entry) => entry.region))],
              [region],
            );
          }
        }
      }
      assert.equal(getDryDoCount(), doCallsBeforeRegion + 1);
      assert.deepEqual([...cacheStore.keys()], [RING_EDGE_CACHE_URL]);

      for (const region of ["SELF", "auto"]) {
        const fromBadGet = await getWeather(`region=${region}`);
        assert.equal(fromBadGet.status, 400);
        assert.equal(fromBadGet.headers.get("Cache-Control"), "no-store");
        const fromBadPost = await post(
          { ...single, query: { region } },
          "198.51.100.13",
        );
        assert.equal(fromBadPost.status, 400);
      }
    }

    // 7. Uncaught exceptions in both DO and Worker return JSON 500 + Cache-Control: no-store + security headers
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
    assertApiHeaders(worker500);
    assert.deepEqual(await worker500.json(), {
      error: "internal_error",
      message: "Internal server error",
    });
  });

  it("batches observations (max 64), commits cursors only after HTTP 2xx, reads back to the cursor, reports --status, and hardens URL/lock/stdin", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "embercline-client-test-"));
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

    const readState = (file: string) =>
      JSON.parse(readFileSync(file, "utf8")) as {
        installed_epoch: number;
        last_send: {
          attempted_epoch: number;
          ok_epoch: number | null;
          result: string;
          http_status: number | null;
          sent_count: number;
        } | null;
        conversations: Record<string, { last_step_index: number }>;
      };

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
          input_tokens: step === 1 ? 10_000 : 2000,
          cache_read_tokens: step === 1 ? 0 : 8000,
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
    let onPost: (() => void) | null = null;
    let rejectWith: (() => Response) | null = null;
    let totalRequests = 0;

    const baseUrl = "http://127.0.0.1:8787";
    const realFetch = globalThis.fetch;
    // Replaces the network: requests to any other origin fail like a refused connection
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      totalRequests += 1;
      if (url.origin !== baseUrl) {
        throw new TypeError("fetch failed");
      }
      if (redirectMode) {
        if (init?.redirect === "error") {
          throw new TypeError("unexpected redirect");
        }
        return Response.json({ accepted: true });
      }
      const method = init?.method ?? "GET";
      const reqUrl = `${url.pathname}${url.search}`;
      if (method !== "POST") {
        receivedRequests.push({ method, url: reqUrl, body: null });
        return Response.json({ generated_at: iso(nowSec), total_samples: 0 });
      }
      postCounter += 1;
      onPost?.();
      if (rejectWith !== null) {
        return rejectWith();
      }
      if (postCounter === failOnPostNumber) {
        return Response.json({ error: "service_unavailable" }, { status: 503 });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      receivedRequests.push({ method, url: reqUrl, body });
      return Response.json({
        accepted: true,
        recorded: body.dry_run !== true,
        accepted_count: Array.isArray(body.observations)
          ? body.observations.length
          : 1,
        ...("query" in body && {
          snapshot: {
            generated_at: iso(nowSec),
            total_samples: 66,
            filters: body.query,
          },
        }),
      });
    };

    try {
      const runMainInProcess = async (
        cliArgs: string[],
        options: {
          envOverrides?: Record<string, string | undefined>;
          input?: string;
          onError?: (err: Error) => void;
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
        // The CLI writes strings; the test runner reports its own events as bytes
        process.stdout.write = ((chunk: string | Uint8Array) => {
          if (typeof chunk !== "string") {
            return origStdoutWrite(chunk);
          }
          stdout += chunk;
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
          await runMain(cliArgs).catch((err: Error) => {
            if (options.onError === undefined) {
              throw err;
            }
            options.onError(err);
          });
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
        for (const item of send1Body.observations) {
          assert.deepEqual(Object.keys(item).sort(), [
            "age_seconds",
            "cache_hit",
            "gap_seconds",
            "model",
            "read_ratio_band",
            "route",
          ]);
        }
        const stateAfter1 = readState(statePath);
        assert.equal(stateAfter1.conversations[convId]?.last_step_index, 65);
        // One last_send per run: result of the latest POST, last accepted epoch, total accepted count
        const { attempted_epoch, ok_epoch, ...send1 } =
          stateAfter1.last_send ?? assert.fail("last_send is null");
        assert.deepEqual(send1, {
          result: "http_error",
          http_status: 503,
          sent_count: 64,
        });
        assert.ok(ok_epoch !== null && ok_epoch <= attempted_epoch);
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
        const stateAfter2 = readState(statePath);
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
          onResponse: () => {},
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
        const defaultSend = readState(defaultStatePath).last_send;
        assert.equal(defaultSend?.result, "ok");
        assert.equal(defaultSend?.sent_count, 66);

        // The lock is held until the last save, each 2xx is saved before the next POST, and age_seconds is
        // measured at each POST: observations over 3,600 s old by then are passed over
        const realNow = Date.now;
        const heldPath = join(tmpRoot, "held-state", "state.json");
        const heldLock = `${heldPath}.lock`;
        for (const run of [
          () => runSend(transcriptPath, convId, baseUrl),
          () =>
            runDefaultMode({
              endpointUrl: baseUrl,
              transcriptPath,
              conversationId: null,
              validatedQuery: {},
              onResponse: () => {},
            }),
        ]) {
          rmSync(join(tmpRoot, "held-state"), { recursive: true, force: true });
          process.env.EMBERCLINE_STATE_FILE = heldPath;
          const steps: Array<number | null> = [];
          const before: number = receivedRequests.length;
          let clockSec = nowSec;
          Date.now = () => clockSec * 1000;
          onPost = () => {
            assert.ok(existsSync(heldLock));
            steps.push(
              existsSync(heldPath)
                ? (readState(heldPath).conversations[convId]?.last_step_index ??
                    null)
                : null,
            );
            // Step 66 is 3,601 s old and step 67 is 3,591 s old at the second POST
            clockSec = nowSec + 3561;
          };
          try {
            await run();
          } finally {
            onPost = null;
            Date.now = realNow;
          }
          assert.deepEqual(steps, [null, 65]);
          assert.equal(existsSync(heldLock), false);
          const sentAges: number[][] = receivedRequests
            .slice(before)
            .map((q) =>
              (
                (q.body?.observations ?? []) as Array<{ age_seconds: number }>
              ).map((o) => o.age_seconds),
            );
          assert.deepEqual(sentAges[0]?.slice(0, 2), [680, 670]);
          assert.deepEqual(sentAges[1], [3591]);
          assert.equal(
            readState(heldPath).conversations[convId]?.last_step_index,
            67,
          );

          // A run whose lock was taken over neither saves nor sends any more
          rmSync(heldPath);
          onPost = () => {
            writeFileSync(`${heldLock}.other`, "1\n", "utf8");
            renameSync(`${heldLock}.other`, heldLock);
          };
          const postsBefore = postCounter;
          try {
            await assert.rejects(run, /Lost the state lock/);
          } finally {
            onPost = null;
          }
          assert.equal(postCounter, postsBefore + 1);
          assert.equal(existsSync(heldPath), false);
          assert.equal(readFileSync(heldLock, "utf8"), "1\n");
        }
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

      // 4. --record mode: --hit, --miss + --route, raw tokens, and fail-fast validation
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
      const recHitResp = await postRecordObservation(
        baseUrl,
        recHitObs,
        false,
        () => {},
      );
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
      assert.deepEqual(recMissObs, {
        model: "claude-opus-4",
        route: "custom-cli",
        gap_seconds: 0,
        cache_hit: false,
      });

      const recTokensObs = buildRecordObservation(
        parseArgs([
          "--record",
          "--model",
          "gpt-5",
          "--gap",
          "3600",
          "--previous-total-input-tokens",
          "4101",
          "--total-input-tokens",
          "30000",
          "--cache-read-tokens",
          "5000",
        ]),
      );
      assert.deepEqual(recTokensObs, {
        model: "gpt-5",
        gap_seconds: 3600,
        previous_total_input_tokens: 4101,
        total_input_tokens: 30_000,
        cache_read_tokens: 5000,
      });

      // --record --test-send posts dry_run synchronously and prints the response
      const testSendArgs = [
        "--record",
        "--model",
        "gpt-5",
        "--gap",
        "45",
        "--hit",
        "--url",
        baseUrl,
        "--test-send",
      ];
      const recordHome = join(tmpRoot, "record-home");
      const recordPath = join(recordHome, "record-status.json");
      const recordEnv = {
        AGY_HOME_DIR: recordHome,
        AGY_HOOKS_FILE: join(recordHome, "hooks.json"),
        EMBERCLINE_CONFIG_FILE: join(recordHome, "config.json"),
        EMBERCLINE_STATE_FILE: join(recordHome, "state.json"),
      };
      const lastRecord = async () => {
        const requestsBefore = totalRequests;
        const filesBefore = existsSync(recordHome) && readdirSync(recordHome);
        const { stdout } = await runMainInProcess(["--status"], {
          envOverrides: recordEnv,
        });
        assert.equal(totalRequests, requestsBefore);
        assert.deepEqual(
          existsSync(recordHome) && readdirSync(recordHome),
          filesBefore,
        );
        return JSON.parse(stdout).last_record;
      };
      const recTestSend = await runMainInProcess(testSendArgs, {
        envOverrides: recordEnv,
      });
      assert.equal(existsSync(recordHome), false);
      assert.equal(await lastRecord(), null);
      assert.equal(JSON.parse(recTestSend.stdout).recorded, false);
      assert.deepEqual(receivedRequests[receivedRequests.length - 1]?.body, {
        observation: { model: "gpt-5", gap_seconds: 45, cache_hit: true },
        dry_run: true,
      });
      const tokenArgs = (previous: string, total: string, read: string) => [
        "--record",
        "--model",
        "gpt-5",
        "--gap",
        "45",
        "--previous-total-input-tokens",
        previous,
        "--total-input-tokens",
        total,
        "--cache-read-tokens",
        read,
        "--url",
        baseUrl,
      ];
      const tokenBody = {
        observation: {
          model: "gpt-5",
          gap_seconds: 45,
          previous_total_input_tokens: 11577,
          total_input_tokens: 30661,
          cache_read_tokens: 11578,
        },
      };
      const beyondPrevious = validateObservationInput(
        tokenBody.observation,
        "APAC",
      );
      assert.equal(beyondPrevious.cache_hit, true);
      assert.equal(beyondPrevious.read_ratio_band, "75_100");
      const recordTokens = (url = baseUrl) =>
        runMainInProcess(
          [...tokenArgs("11577", "30661", "11578").slice(0, -1), url],
          { envOverrides: recordEnv },
        );
      await recordTokens();
      assert.deepEqual(
        receivedRequests[receivedRequests.length - 1]?.body,
        tokenBody,
      );
      // The result goes to its own file with exactly these fields; the state file is not created
      const recorded = await lastRecord();
      assert.ok(recorded.attempted_epoch >= nowSec);
      const okRecord = {
        attempted_epoch: recorded.attempted_epoch,
        ok_epoch: recorded.attempted_epoch,
        result: "ok",
        http_status: 200,
        sent_count: 1,
      };
      assert.deepEqual(JSON.parse(readFileSync(recordPath, "utf8")), {
        version: 1,
        last_record: okRecord,
      });
      assert.equal(statSync(recordPath).mode & 0o777, 0o600);
      assert.deepEqual(readdirSync(recordHome), ["record-status.json"]);

      // Failures replace the result and keep ok_epoch; an older attempt does not replace a newer one
      const storeRecord = (last_record: object) =>
        writeFileSync(recordPath, JSON.stringify({ version: 1, last_record }));
      storeRecord({ ...okRecord, attempted_epoch: 5, ok_epoch: 5 });
      try {
        for (const status of [503, 403]) {
          rejectWith = () => new Response("", { status });
          await assert.rejects(recordTokens());
          const failed = await lastRecord();
          assert.deepEqual(failed, {
            attempted_epoch: failed.attempted_epoch,
            ok_epoch: 5,
            result: "http_error",
            http_status: status,
            sent_count: 0,
          });
          assert.ok(failed.attempted_epoch >= nowSec);
        }
      } finally {
        rejectWith = null;
      }
      await assert.rejects(recordTokens("http://127.0.0.1:1"));
      const unreachable = await lastRecord();
      assert.deepEqual(unreachable, {
        attempted_epoch: unreachable.attempted_epoch,
        ok_epoch: 5,
        result: "network_error",
        http_status: null,
        sent_count: 0,
      });
      const newerRecord = { ...unreachable, attempted_epoch: nowSec + 1000 };
      storeRecord(newerRecord);
      await recordTokens();
      const kept = await lastRecord();
      assert.ok(kept.ok_epoch >= nowSec);
      assert.deepEqual(kept, { ...newerRecord, ok_epoch: kept.ok_epoch });

      // An invalid file stops --status and names the file; the install removes it, --record replaces it
      const { sent_count: _, ...missingField } = okRecord;
      for (const invalid of [
        "{",
        JSON.stringify({ version: 1, last_record: null }),
        JSON.stringify({ version: 1, last_record: okRecord, model: "gpt-5" }),
        ...[
          missingField,
          { ...okRecord, model: "gpt-5" },
          { ...okRecord, http_status: "200" },
          { ...okRecord, http_status: 503 },
          { ...okRecord, sent_count: 2 },
        ].map((last_record) => JSON.stringify({ version: 1, last_record })),
      ]) {
        writeFileSync(recordPath, invalid);
        await assert.rejects(lastRecord(), (err: Error) =>
          err.message.includes(recordPath),
        );
        assert.equal(
          removeInvalidRecordStatus(recordEnv.EMBERCLINE_STATE_FILE),
          recordPath,
        );
        assert.equal(existsSync(recordPath), false);
      }
      writeFileSync(recordPath, "{");
      await recordTokens();
      assert.equal((await lastRecord()).result, "ok");

      // A result that cannot be saved is a warning; the accepted POST still succeeds
      rmSync(recordPath);
      mkdirSync(recordPath);
      const unsaved = await recordTokens();
      assert.equal(JSON.parse(unsaved.stdout).accepted, true);
      assert.match(
        unsaved.stderr,
        /^embercline-hook: warning: could not save the send result to [^\n]+\n$/,
      );
      await runMainInProcess([
        ...tokenArgs("11577", "30661", "11578"),
        "--test-send",
      ]);
      assert.deepEqual(receivedRequests[receivedRequests.length - 1]?.body, {
        ...tokenBody,
        dry_run: true,
      });
      const requestsBeforeBadTokens = totalRequests;
      for (const [previous, total, read, message] of [
        ["4100", "9000", "0", /--previous-total-input-tokens must be >= 4101/],
        ["9000", "8000", "0", /--total-input-tokens must be >= 9000 /],
        ["9000", "-1", "0", /Invalid integer for --total-input-tokens/],
        ["9000", "9000", "-1", /Invalid integer for --cache-read-tokens/],
        ["9000", "9500", "9501", /--cache-read-tokens must be <= 9500 /],
      ] as const) {
        for (const extra of [[], ["--test-send"], ["--detach"]]) {
          await assert.rejects(
            runMainInProcess([...tokenArgs(previous, total, read), ...extra]),
            message,
          );
        }
      }
      const completeTokens = tokenArgs("9", "9", "9");
      for (const flag of [
        "--previous-total-input-tokens",
        "--total-input-tokens",
        "--cache-read-tokens",
      ]) {
        await assert.rejects(
          runMainInProcess(
            completeTokens.toSpliced(completeTokens.indexOf(flag), 2),
          ),
          /must all be provided$/,
        );
      }
      for (const flag of ["--hit", "--miss"]) {
        await assert.rejects(
          runMainInProcess([
            ...completeTokens.slice(0, 5),
            flag,
            "--previous-total-input-tokens",
            "9",
          ]),
          /^Error: Cannot combine --hit\/--miss with /,
        );
      }
      await assert.rejects(
        runMainInProcess(["--read-only", "--previous-total-input-tokens", "9"]),
        /only supported with --record$/,
      );
      assert.equal(totalRequests, requestsBeforeBadTokens);
      const countBeforeBadTestSend = receivedRequests.length;
      await assert.rejects(
        runMainInProcess([...testSendArgs, "--detach"]),
        /Cannot combine --test-send with --detach/,
      );
      for (const modeArgs of [
        [],
        ["--read-only"],
        ["--send", "--transcript", transcriptPath],
        ["--dry-run", transcriptPath],
        ["--hook"],
      ]) {
        await assert.rejects(
          runMainInProcess([...modeArgs, "--test-send", "--url", baseUrl]),
          /only supported with --record/,
        );
      }
      assert.equal(receivedRequests.length, countBeforeBadTestSend);

      // --record --conversation compares each turn with the last one of the same name
      {
        const dir = join(tmpRoot, "conversation-home");
        const file = join(dir, "record-conversations.json");
        const status = join(dir, "record-status.json");
        const convState = join(dir, "state.json");
        const name = "secret name";
        const digest = createHash("sha256").update(name).digest("hex");
        const turnArgs = (
          model: string,
          total: number,
          conversation = name,
        ) => [
          "--record",
          "--conversation",
          conversation,
          "--model",
          model,
          "--total-input-tokens",
          String(total),
          "--cache-read-tokens",
          "1",
        ];
        const at = (
          nowEpoch: number,
          total: number,
          { model = "gpt-5-high", conversation = name, testSend = false } = {},
        ) =>
          recordConversationTurn({
            turn: buildConversationTurn(
              parseArgs(turnArgs(model, total, conversation)),
            ),
            endpointUrl: baseUrl,
            statePath: convState,
            testSend,
            nowEpoch,
          });
        const skipped = (reason: string) => ({ skipped: true, reason });
        const stored = () => JSON.parse(readFileSync(file, "utf8"));
        const lastBody = () => receivedRequests.at(-1)?.body;
        const sentBody = (gap: number, previous: number, total: number) => ({
          observation: {
            model: "gpt-5",
            gap_seconds: gap,
            previous_total_input_tokens: previous,
            total_input_tokens: total,
            cache_read_tokens: 1,
          },
        });

        // Rejected arguments neither send nor write
        const requestsBefore = totalRequests;
        for (const [bad, message] of [
          [[...turnArgs("gpt-5", 9), "--gap", "1"], /Cannot combine/],
          [
            [...turnArgs("gpt-5", 9), "--previous-total-input-tokens", "9"],
            /Cannot combine/,
          ],
          [[...turnArgs("gpt-5", 9), "--hit"], /Cannot combine/],
          [[...turnArgs("gpt-5", 9), "--miss"], /Cannot combine/],
          [turnArgs("gpt-5", 9, ""), /non-empty name/],
          [turnArgs("gpt-5", 0), /--total-input-tokens must be >= 1/],
          [turnArgs("gpt-5", 9).slice(0, -2), /requires --total-input-tokens/],
          [["--read-only", "--conversation", "x"], /only supported with/],
        ] as Array<[string[], RegExp]>) {
          await assert.rejects(
            runMainInProcess([...bad, "--url", baseUrl], {
              envOverrides: { EMBERCLINE_STATE_FILE: convState },
            }),
            message,
          );
        }
        for (const taken of [
          "Record-Conversations.json",
          "record-conversations.json.lock",
        ]) {
          await assert.rejects(
            runMainInProcess([...turnArgs("gpt-5", 9), "--url", baseUrl], {
              envOverrides: { EMBERCLINE_STATE_FILE: join(dir, taken) },
            }),
            /must not be named/,
          );
        }
        assert.equal(totalRequests, requestsBefore);
        assert.equal(existsSync(dir), false);

        mkdirSync(dir);
        writeFileSync(convState, "untouched");
        const t = nowSec;
        assert.deepEqual(await at(t, 5000), skipped("first_turn"));
        assert.deepEqual(stored(), {
          version: 1,
          conversations: {
            [`live:${digest}`]: {
              last_epoch: t,
              last_model: "gpt-5-high",
              last_total_tokens: 5000,
              updated_epoch: t,
            },
          },
        });
        assert.equal(statSync(file).mode & 0o777, 0o600);

        // The last turn is removed and the lock released before the POST
        onPost = () => {
          assert.deepEqual(stored().conversations, {});
          assert.equal(existsSync(`${file}.lock`), false);
        };
        try {
          assert.equal(
            (await at(t + 7, 6000, { model: " GPT-5-High " })).accepted,
            true,
          );
        } finally {
          onPost = null;
        }
        assert.deepEqual(lastBody(), sentBody(7, 5000, 6000));
        const sentRecord = JSON.parse(readFileSync(status, "utf8"));
        assert.equal(sentRecord.last_record.result, "ok");

        for (const [epoch, total, model, reason] of [
          [t + 10, 7000, "gpt-6-high", "model_mismatch"],
          [t + 20, 8000, "gpt-6-low", "model_mismatch"],
          [t + 30, 7999, "gpt-6-low", "input_tokens_decreased"],
        ] as const) {
          assert.deepEqual(await at(epoch, total, { model }), skipped(reason));
        }
        assert.equal(
          (await at(t + 41, 8500, { model: "gpt-6-low" })).accepted,
          true,
        );
        assert.deepEqual(lastBody(), {
          observation: {
            ...sentBody(11, 7999, 8500).observation,
            model: "gpt-6",
          },
        });

        // Skipped turns are saved without the reason and keep ok_epoch
        const late = t + 41 + 3601;
        const model = "gpt-6-low";
        assert.deepEqual(
          await at(late, 4100, { model }),
          skipped("first_turn"),
        );
        assert.deepEqual(JSON.parse(readFileSync(status, "utf8")), {
          version: 1,
          last_record: {
            attempted_epoch: late,
            ok_epoch: t + 41,
            result: "skipped",
            http_status: null,
            sent_count: 0,
          },
        });
        const shown = await runMainInProcess(["--status"], {
          envOverrides: {
            ...recordEnv,
            EMBERCLINE_STATE_FILE: join(dir, "none"),
          },
        });
        assert.equal(JSON.parse(shown.stdout).last_record.result, "skipped");
        assert.deepEqual(
          await at(late + 1, 5000, { model }),
          skipped("input_too_short"),
        );
        // A turn from the future is forgotten
        assert.deepEqual(
          await at(late, 5000, { model }),
          skipped("gap_out_of_range"),
        );
        assert.deepEqual(stored().conversations, {});

        // A failed send leaves no turn to compare with
        await at(late, 5000);
        rejectWith = () => new Response("", { status: 503 });
        try {
          await assert.rejects(at(late + 1, 5000), /failed with HTTP 503$/);
        } finally {
          rejectWith = null;
        }
        assert.deepEqual(await at(late + 2, 5100), skipped("first_turn"));
        await at(late + 5, 5200);
        assert.deepEqual(lastBody(), sentBody(3, 5100, 5200));

        // A turn recorded during the POST is not replaced by the older one
        let during: Promise<unknown> | null = null;
        onPost = () => {
          onPost = null;
          during = at(late + 8, 5400);
        };
        await at(late + 7, 5300);
        assert.deepEqual(await during, skipped("first_turn"));
        assert.equal(
          stored().conversations[`live:${digest}`].last_epoch,
          late + 8,
        );

        // --test-send has its own turns and leaves the others and the result alone
        const live = stored().conversations;
        const statusBefore = readFileSync(status, "utf8");
        const test = { testSend: true };
        assert.deepEqual(await at(late + 9, 5000, test), skipped("first_turn"));
        await at(late + 10, 5000, test);
        assert.deepEqual(lastBody(), {
          ...sentBody(1, 5000, 5000),
          dry_run: true,
        });
        assert.deepEqual(
          await at(late + 11, 5000, { ...test, model: "gpt-6" }),
          skipped("model_mismatch"),
        );
        const { [`test:${digest}`]: testTurn, ...others } =
          stored().conversations;
        assert.equal(testTurn.last_model, "gpt-6");
        assert.deepEqual(others, live);
        assert.equal(readFileSync(status, "utf8"), statusBefore);

        // Every write removes the turns of the other conversations after 60 minutes
        await at(late + 11 + 3600, 5000, { conversation: "b" });
        assert.equal(Object.keys(stored().conversations).length, 2);
        await at(late + 12 + 3600, 5000, { conversation: "b" });
        assert.equal(Object.keys(stored().conversations).length, 1);

        // Invalid contents are replaced; a file that cannot be read stops the run before sending
        const cli = () =>
          runMainInProcess([...turnArgs("gpt-5", 5000), "--url", baseUrl], {
            envOverrides: { EMBERCLINE_STATE_FILE: convState },
          });
        for (const invalid of [
          "{",
          '{"version":1,"conversations":{"x":{}}}',
          JSON.stringify({
            version: 1,
            conversations: { [`live:${digest}`]: { ...testTurn, name } },
          }),
        ]) {
          writeFileSync(file, invalid);
          const recreated = await cli();
          assert.deepEqual(JSON.parse(recreated.stdout), skipped("first_turn"));
          assert.match(
            recreated.stderr,
            /^embercline-hook: recreated [^\n]+ because its contents were not valid\n$/,
          );
        }
        rmSync(file);
        mkdirSync(file);
        const beforeUnreadable = totalRequests;
        await assert.rejects(cli(), /Cannot read record conversations file/);
        assert.equal(totalRequests, beforeUnreadable);
        assert.equal(readFileSync(convState, "utf8"), "untouched");
        assert.deepEqual(readdirSync(dir).sort(), [
          "record-conversations.json",
          "record-status.json",
          "state.json",
        ]);
      }

      // --gap outside --record is a query filter: same condition via POST query (unsent > 0), GET (unsent = 0), and --read-only
      const gapEnv = {
        AGY_HOME_DIR: tmpRoot,
        EMBERCLINE_STATE_FILE: join(tmpRoot, "gap-state", "state.json"),
      };
      const gapArgs = [
        ...["--resolution", "5", "--window", "60", "--gap", "420"],
        ...["--model", "gpt-5", "--url", baseUrl],
      ];
      const lastRequest = () => receivedRequests[receivedRequests.length - 1];
      await runMainInProcess([...gapArgs, transcriptPath], {
        envOverrides: gapEnv,
      });
      assert.equal(lastRequest()?.method, "POST");
      assert.deepEqual(lastRequest()?.body?.query, {
        resolution_minutes: 5,
        window_minutes: 60,
        model: "gpt-5",
        gap_seconds: 420,
      });
      for (const modeArgs of [[transcriptPath], ["--read-only"]]) {
        await runMainInProcess([...gapArgs, ...modeArgs], {
          envOverrides: gapEnv,
        });
        assert.equal(lastRequest()?.method, "GET");
        assert.equal(
          lastRequest()?.url,
          "/api/v1/weather?resolution_minutes=5&window_minutes=60&model=gpt-5&gap_seconds=420",
        );
      }
      const countBeforeBadGap = receivedRequests.length;
      for (const badGap of ["-1", "3601", "1.5", "abc"]) {
        for (const modeArgs of [[transcriptPath], ["--read-only"]]) {
          await assert.rejects(
            runMainInProcess([...modeArgs, "--gap", badGap, "--url", baseUrl], {
              envOverrides: gapEnv,
            }),
            /--gap/,
          );
        }
      }
      for (const modeArgs of [
        ["--send", "--transcript", transcriptPath],
        ["--dry-run", transcriptPath],
        ["--hook"],
      ]) {
        await assert.rejects(
          runMainInProcess([...modeArgs, "--gap", "420", "--url", baseUrl]),
          /--gap is only supported with/,
        );
      }
      assert.equal(receivedRequests.length, countBeforeBadGap);

      // --region self is sent as is on POST (unsent > 0), GET (unsent = 0), and --read-only
      const regionEnv = {
        AGY_HOME_DIR: tmpRoot,
        EMBERCLINE_STATE_FILE: join(tmpRoot, "region-state", "state.json"),
      };
      const regionArgs = ["--region", "self", "--url", baseUrl];
      await runMainInProcess([...regionArgs, transcriptPath], {
        envOverrides: regionEnv,
      });
      assert.equal(lastRequest()?.method, "POST");
      assert.deepEqual(lastRequest()?.body?.query, { region: "self" });
      for (const modeArgs of [[transcriptPath], ["--read-only"]]) {
        await runMainInProcess([...regionArgs, ...modeArgs], {
          envOverrides: regionEnv,
        });
        assert.equal(lastRequest()?.method, "GET");
        assert.equal(lastRequest()?.url, "/api/v1/weather?region=self");
      }
      const requestsBeforeBadRegion = totalRequests;
      for (const badRegion of ["SELF", "auto"]) {
        for (const modeArgs of [[transcriptPath], ["--read-only"]]) {
          await assert.rejects(
            runMainInProcess(
              [...modeArgs, "--region", badRegion, "--url", baseUrl],
              { envOverrides: regionEnv },
            ),
            /--region/,
          );
        }
      }
      assert.equal(totalRequests, requestsBeforeBadRegion);

      // HTTP 400: the status line, then message and the first 5 errors; cursors stay and last_send is saved
      const statusLine = `POST ${baseUrl}/api/v1/observations failed with HTTP 400`;
      const rejection = (count: number) => ({
        error: "invalid_request",
        message: "Invalid\u001b[31m \u202eobservations",
        errors: Array.from({ length: count }, (_, index) => ({
          index,
          field: "model",
          reason: "bad\nreason",
        })),
      });
      const printed = (count: number) =>
        [
          statusLine,
          "  Invalid\uFFFD[31m \uFFFDobservations",
          ...Array.from(
            { length: Math.min(count, 5) },
            (_, index) => `  [${index}] model: bad\uFFFDreason`,
          ),
          ...(count > 5 ? [`  ... and ${count - 5} more`] : []),
        ].join("\n");
      const rejectedStatePath = join(tmpRoot, "rejected-state", "state.json");
      const rejectedEnv = {
        AGY_HOME_DIR: tmpRoot,
        EMBERCLINE_STATE_FILE: rejectedStatePath,
      };
      const sendArgs = ["--send", "--transcript", transcriptPath];
      try {
        // Every mode prints through the same function, so one of them covers the other bodies
        for (const [cliArgs, respond, message] of [
          ...[
            testSendArgs,
            testSendArgs.slice(0, -1),
            [transcriptPath, "--url", baseUrl],
            [...sendArgs, "--url", baseUrl],
          ].map((args) => [
            args,
            () => Response.json(rejection(7), { status: 400 }),
            printed(7),
          ]),
          [
            testSendArgs,
            () => Response.json(rejection(5), { status: 400 }),
            printed(5),
          ],
          [
            testSendArgs,
            () => new Response("<html>", { status: 400 }),
            statusLine,
          ],
          [
            testSendArgs,
            () => Response.json({ message: "x", errors: [1] }, { status: 400 }),
            statusLine,
          ],
        ] as Array<[string[], () => Response, string]>) {
          rejectWith = respond;
          await assert.rejects(
            runMainInProcess(cliArgs, { envOverrides: rejectedEnv }),
            { message },
          );
        }
      } finally {
        rejectWith = null;
      }
      const rejectedState = readState(rejectedStatePath);
      assert.equal(rejectedState.last_send?.http_status, 400);
      assert.equal(
        rejectedState.conversations[convId]?.last_step_index ?? 1,
        1,
      );
      rejectWith = () => Response.json(rejection(7), { status: 400 });
      const rejectedRun = await runEntry(
        join(import.meta.dirname, "../client/embercline-hook.mjs"),
        testSendArgs,
        { ...process.env },
        { exits: true },
      ).finally(() => {
        rejectWith = null;
      });
      assert.equal(rejectedRun.status, 1);
      assert.equal(rejectedRun.stdout, "");
      assert.equal(rejectedRun.stderr, `embercline-hook: ${printed(7)}\n`);

      // A server with another client version: one update line on stderr, stdout unchanged
      assert.equal(CLIENT_VERSION, packageJson.version);
      assert.equal(CLIENT_VERSION_HEADER, "X-Embercline-Client-Version");
      assert.equal(
        (await runMainInProcess(["--version"])).stdout,
        `${packageJson.version}\n`,
      );
      {
        const updateHome = join(tmpRoot, "update-home");
        mkdirSync(updateHome);
        const updateUrl = `${baseUrl}/it's`;
        const configPath = join(updateHome, "config.json");
        const hooksPath = join(updateHome, "hooks.json");
        const sender = ["--transcript", transcriptPath, "--url", updateUrl];
        const record = [...testSendArgs.slice(0, -2), updateUrl];
        const manualModes = [
          ["--read-only", "--url", updateUrl],
          sender,
          record,
          [...record, "--test-send"],
        ];
        const mockFetch = globalThis.fetch;
        let reply: { status: number; version: string | null; body: BodyInit };
        let runs = 0;
        const run = async (
          cliArgs: string[],
          status: number,
          version: string | null,
          body: BodyInit = JSON.stringify({
            error: "invalid_request",
            message: "unknown\u001b \u202eparameter",
            snapshot: {},
          }),
        ) => {
          reply = { status, version, body };
          const env = {
            AGY_HOME_DIR: tmpRoot,
            AGY_HOOKS_FILE: hooksPath,
            EMBERCLINE_CONFIG_FILE: configPath,
            EMBERCLINE_STATE_FILE: join(updateHome, `${runs++}`, "state.json"),
          };
          let error = "";
          const { stdout, stderr } = await runMainInProcess(cliArgs, {
            envOverrides: env,
            onError: (err) => {
              error = err.message;
            },
          });
          assert.equal(error === "", status === 200, error);
          return { stdout, stderr, error };
        };
        const other = "9.9.9";
        const versions = `embercline-hook: this client is version ${CLIENT_VERSION}, but the server provides`;
        const notice = `${versions} ${other}; to update: curl -fsSL '${baseUrl}/install.sh' | sh -s -- --url '${baseUrl}/it'\\''s'\n`;
        globalThis.fetch = async () =>
          new Response(reply.body, {
            status: reply.status,
            headers:
              reply.version === null
                ? {}
                : { [CLIENT_VERSION_HEADER]: reply.version },
          });
        try {
          for (const cliArgs of manualModes) {
            const same = await run(cliArgs, 200, CLIENT_VERSION);
            assert.equal(same.stderr, "");
            const updated = await run(cliArgs, 200, other);
            assert.equal(updated.stderr, notice);
            assert.equal(updated.stdout, same.stdout);
            const rejected = await run(cliArgs, 400, other);
            assert.equal(rejected.stderr, notice);
            assert.equal(rejected.stdout, "");
          }
          const [readOnly = []] = manualModes;
          assert.equal((await run(readOnly, 200, null)).stderr, "");
          assert.equal(
            (await run(["--send", ...sender], 200, other)).stderr,
            "",
          );

          // A failed GET prints the message of an { error, message } body after the status line
          const getLine = `GET ${updateUrl}/api/v1/weather failed with HTTP`;
          for (const [status, body, printed] of [
            [400, undefined, "\n  unknown\uFFFD \uFFFDparameter"],
            [503, '{"error":"e","message":"m"}', "\n  m"],
            [400, '{"message":"m"}', ""],
            [502, "<html>", ""],
            [500, "", ""],
          ] as Array<[number, string | undefined, string]>) {
            assert.equal(
              (await run(readOnly, status, null, body)).error,
              `${getLine} ${status}${printed}`,
            );
          }

          // With a config file, the command keeps its URL and a left out Stop hook
          const saved = "http://localhost:1/saved";
          const savedCommand = `curl -fsSL 'http://localhost:1/install.sh' | sh -s -- --url '${saved}'`;
          writeFileSync(configPath, JSON.stringify({ url: saved }));
          const long = `9\u009b${"9".repeat(60)}`;
          assert.equal(
            (await run(readOnly, 200, long)).stderr,
            `${versions} 9\uFFFD${"9".repeat(30)}; to update: ${savedCommand} --no-hook\n`,
          );
          writeFileSync(
            hooksPath,
            JSON.stringify({ embercline: { Stop: [{ command: "x" }] } }),
          );
          assert.equal(
            (await run(readOnly, 200, other)).stderr,
            `${versions} ${other}; to update: ${savedCommand}\n`,
          );
          writeFileSync(hooksPath, "{not-json");
          assert.equal(
            (await run(readOnly, 200, other)).stderr,
            `${versions} ${other}; could not check whether the Stop hook is registered, so add --no-hook to the update command to keep automatic sending off: ${savedCommand}\n`,
          );
          writeFileSync(configPath, "{not-json");
          assert.equal(
            (await run(readOnly, 200, other)).stderr,
            `${versions} ${other}; no update command is shown because ${configPath} could not be read or has no valid server URL\n`,
          );
        } finally {
          globalThis.fetch = mockFetch;
        }
      }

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
          "--previous-total-input-tokens",
          "100",
          "--total-input-tokens",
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
          "500",
          "--cache-read-tokens",
          "500",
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
      await assert.rejects(() =>
        postRecordObservation(baseUrl, recHitObs, false, () => {}),
      );
      await assert.rejects(() => fetchWeatherSnapshot(baseUrl, {}, () => {}));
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

      // 9. --status: no network, no writes, and matching counts in each delivery state
      const statusHome = join(tmpRoot, "status-home");
      const statusLogs = join(
        statusHome,
        ".gemini/antigravity-cli/brain",
        convId,
        ".system_generated/logs",
      );
      mkdirSync(statusLogs, { recursive: true });
      const statusTranscript = join(statusLogs, "transcript.jsonl");
      const statusState = join(statusHome, "state.json");
      const statusEnv = {
        AGY_HOME_DIR: statusHome,
        EMBERCLINE_STATE_FILE: statusState,
        EMBERCLINE_CONFIG_FILE: validCfgPath,
        AGY_HOOKS_FILE: join(statusHome, "hooks.json"),
      };
      const listFiles = () =>
        readdirSync(statusHome, { recursive: true, withFileTypes: true }).map(
          (e) => {
            const file = join(e.parentPath, e.name);
            return [file, e.isFile() ? readFileSync(file, "utf8") : null];
          },
        );
      const sendStatusTranscript = async (steps: number, url: string) => {
        writeFileSync(
          statusTranscript,
          `${rows.slice(0, steps).join("\n")}\n`,
          "utf8",
        );
        await runMainInProcess(
          ["--send", "--transcript", statusTranscript, "--url", url],
          { envOverrides: statusEnv },
        );
      };
      const checkStatus = async (
        oldestPendingStep: number | null,
        expected: Record<string, unknown>,
      ) => {
        const filesBefore = listFiles();
        const requestsBefore = totalRequests;
        const startedSec = Math.floor(Date.now() / 1000);
        const { stdout } = await runMainInProcess(["--status"], {
          envOverrides: statusEnv,
        });
        assert.equal(totalRequests, requestsBefore);
        assert.deepEqual(listFiles(), filesBefore);
        const settingsHash = computeLocalSettingsHash({ homeDir: statusHome });
        for (const secret of [convId, tmpRoot, "transcript", settingsHash]) {
          assert.equal(stdout.includes(secret), false, secret);
        }
        const { last_send, recent, ...rest } = JSON.parse(stdout);
        assert.equal(Object.keys(JSON.parse(stdout))[0], "client_version");
        assert.deepEqual(rest, {
          client_version: packageJson.version,
          endpoint_url: baseUrl,
          stop_hook_registered: false,
          last_record: null,
        });
        const { oldest_pending_age_seconds: age, ...counts } = recent;
        assert.deepEqual(counts, {
          window_minutes: 60,
          conversations: 1,
          excluded_steps: { first_turn: 1 },
          ...expected,
        });
        if (oldestPendingStep === null) {
          assert.equal(age, null);
        } else {
          const pendingEpoch = nowSec - (70 - oldestPendingStep) * 10;
          assert.ok(
            age >= startedSec - pendingEpoch &&
              age <= Math.floor(Date.now() / 1000) - pendingEpoch,
            String(age),
          );
        }
        return last_send;
      };

      await sendStatusTranscript(1, baseUrl);
      assert.equal(
        await checkStatus(null, { sent_steps: 0, pending_observations: 0 }),
        null,
      );

      await sendStatusTranscript(3, "http://127.0.0.1:1");
      const refused = await checkStatus(2, {
        sent_steps: 0,
        pending_observations: 2,
      });
      assert.deepEqual(refused, {
        attempted_epoch: refused.attempted_epoch,
        ok_epoch: null,
        result: "network_error",
        http_status: null,
        sent_count: 0,
      });

      await sendStatusTranscript(3, baseUrl);
      const delivered = await checkStatus(null, {
        sent_steps: 2,
        pending_observations: 0,
      });
      assert.deepEqual(delivered, {
        attempted_epoch: delivered.attempted_epoch,
        ok_epoch: delivered.attempted_epoch,
        result: "ok",
        http_status: 200,
        sent_count: 2,
      });

      // A later failure keeps ok_epoch; an attempt older than the stored one does not replace it
      const agedState = readState(statusState);
      const agedSend = { ...delivered, attempted_epoch: 5, ok_epoch: 5 };
      writeFileSync(
        statusState,
        JSON.stringify({ ...agedState, last_send: agedSend }),
      );
      failOnPostNumber = postCounter + 1;
      await sendStatusTranscript(4, baseUrl);
      const failed = await checkStatus(4, {
        sent_steps: 2,
        pending_observations: 1,
      });
      assert.ok(failed.attempted_epoch >= nowSec);
      assert.deepEqual(failed, {
        attempted_epoch: failed.attempted_epoch,
        ok_epoch: 5,
        result: "http_error",
        http_status: 503,
        sent_count: 0,
      });
      const newerSend = { ...failed, attempted_epoch: nowSec + 1000 };
      writeFileSync(
        statusState,
        JSON.stringify({ ...agedState, last_send: newerSend }),
      );
      await sendStatusTranscript(4, "http://127.0.0.1:1");
      assert.deepEqual(readState(statusState).last_send, newerSend);

      writeFileSync(statusState, '{"version":1,"conversations":{}}');
      await assert.rejects(
        runMainInProcess(["--status"], { envOverrides: statusEnv }),
        (err: Error) =>
          err.message.includes(statusState) &&
          err.message.includes("re-run install.sh"),
      );
      for (const extra of [["--read-only"], ["--gap", "5"], ["--url", "x"]]) {
        await assert.rejects(runMainInProcess(["--status", ...extra]));
      }
      const hookHelp = (await runMainInProcess(["--help"])).stdout;
      assert.match(hookHelp, /sent_steps: /);
      assert.match(hookHelp, /--previous-total-input-tokens .*at least 4101 /);
      assert.match(hookHelp, /--version +Prints the version of this client/);
      assert.match(hookHelp, /--status +Prints client_version /);

      // 9b. Reading back to the cursor: long turns, read limit, broken rows, settings change, 65+ conversations
      {
        const longDir = join(tmpRoot, "long-home");
        const longState = join(tmpRoot, "long-state", "state.json");
        const longEnv = {
          AGY_HOME_DIR: longDir,
          EMBERCLINE_STATE_FILE: longState,
        };
        const row = (step: number, ago: number, extra = {}) =>
          `${JSON.stringify({
            type: "PLANNER_RESPONSE",
            step_index: step,
            created_at: iso(nowSec - ago),
            model: "gpt-5-high",
            input_tokens: 2000,
            cache_read_tokens: 8000,
            ...extra,
          })}\n`;
        const filler = (bytes: number) =>
          `${JSON.stringify({ type: "TOOL", text: "x".repeat(bytes) })}\n`;
        const writeConv = (n: number, text: string) => {
          const id = `22222222-2222-3333-4444-${String(n).padStart(12, "0")}`;
          const dir = join(
            longDir,
            ".gemini/antigravity-cli/brain",
            id,
            ".system_generated/logs",
          );
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "transcript.jsonl"), text, "utf8");
          return join(dir, "transcript.jsonl");
        };
        const runDefault = async (extra: string[] = []) => {
          const before = receivedRequests.length;
          await runMainInProcess(["--url", baseUrl, ...extra], {
            envOverrides: longEnv,
          });
          return receivedRequests
            .slice(before)
            .flatMap(
              (r) =>
                (r.body?.observations ?? []) as Array<{ gap_seconds: number }>,
            )
            .map((o) => o.gap_seconds);
        };

        const head = row(1, 1000) + row(2, 990);
        const turn = row(3, 980) + row(4, 680) + filler(270_000) + row(5, 675);
        const longPath = writeConv(0, head);
        assert.deepEqual(await runDefault(), [10]);
        writeFileSync(longPath, head + turn, "utf8");

        // Without a cursor, a long first turn is read back to its start or to a response over 60 minutes old
        const firstSend = (text: string, maxScanBytes?: number) => {
          writeFileSync(longPath, text, "utf8");
          const scan = scanTranscript(longPath, {
            cursor: null,
            nowEpoch: nowSec,
            ...(maxScanBytes !== undefined && { maxScanBytes }),
          });
          return evaluateTranscriptPairs(scan, {
            cursor: null,
            currentSettingsHash: "h",
            nowEpoch: nowSec,
          }).evaluations.map((e) => [
            e.step_index,
            e.reason ?? e.payload?.observation.gap_seconds,
          ]);
        };
        assert.deepEqual(firstSend(head + turn), [
          [1, "first_turn"],
          [2, 10],
          [3, 10],
          [4, 300],
          [5, 5],
        ]);
        assert.deepEqual(
          firstSend(row(0, 9000) + filler(70_000) + row(1, 4000) + turn),
          [
            [1, "stale_observation"],
            [3, 3020],
            [4, 300],
            [5, 5],
          ],
        );
        assert.deepEqual(
          firstSend(head + turn + row(6, 670), 2 * SCAN_CHUNK_BYTES),
          [
            [5, "discontinuous"],
            [6, 5],
          ],
        );

        // The amount read depends on what was written since the cursor, not on the file length
        const cursor = {
          last_step_index: 2,
          last_epoch: nowSec - 990,
          last_model: "gpt-5-high",
          last_total_tokens: 10_000,
        };
        const scanOptions = { cursor, nowEpoch: nowSec };
        const bytesReadAfter = (historyBytes: number) => {
          writeConv(0, filler(historyBytes) + head + turn);
          return scanTranscript(longPath, scanOptions).bytesRead;
        };
        const bytesRead = bytesReadAfter(70_000);
        assert.equal(bytesReadAfter(700_000), bytesRead);
        assert.ok(bytesRead <= turn.length + 2 * SCAN_CHUNK_BYTES);

        // Read limit reached before the cursor: no pair without a confirmed predecessor
        const limited = scanTranscript(longPath, {
          ...scanOptions,
          maxScanBytes: 2 * SCAN_CHUNK_BYTES,
        });
        assert.equal(limited.bytesRead, 2 * SCAN_CHUNK_BYTES);
        const limitedResult = evaluateTranscriptPairs(
          {
            ...limited,
            responses: [
              ...limited.responses,
              makeResponse(6, nowSec - 670, "gpt-5-high", 2000, 8000),
            ],
          },
          {
            cursor: {
              ...cursor,
              last_settings_hash: "h",
              updated_epoch: nowSec,
            },
            currentSettingsHash: "h",
            nowEpoch: nowSec,
          },
        );
        assert.deepEqual(
          limitedResult.evaluations.map((e) => [
            e.step_index,
            e.reason,
            e.payload?.observation.gap_seconds,
          ]),
          [
            [5, "discontinuous", undefined],
            [6, null, 5],
          ],
        );
        assert.deepEqual(await runDefault(), [10, 300, 5]);

        // A truncated or regenerated transcript: only responses newer than the cursor are sent, once
        const kept3 = head + row(3, 980);
        for (const [text, sent, step] of [
          [kept3, [], 3], // nothing new: the cursor moves back to the last response
          [kept3 + row(4, 600), [380], 4],
          [kept3 + row(4, 500), [480], 4], // same step, newer time
          [kept3 + row(4, 500, { input_tokens: 3000 }), [], 4], // same step and time
          [kept3 + row(4, 490) + row(5, 480), [490, 10], 5], // grown past the cursor
        ] as Array<[string, number[], number]>) {
          writeFileSync(longPath, text, "utf8");
          const status = JSON.parse(
            (await runMainInProcess(["--status"], { envOverrides: longEnv }))
              .stdout,
          ).recent;
          assert.equal(status.pending_observations, sent.length);
          assert.deepEqual(await runDefault(), sent);
          assert.equal(
            Object.values(readState(longState).conversations)[0]
              ?.last_step_index,
            step,
          );
          assert.deepEqual(await runDefault(), []);
        }

        const broken =
          row(1, 100) +
          row(2, 90) +
          row(3, 80) +
          '{"type":"PLANNER_RESPONSE","step_index":4,\n' +
          row(5, 60) +
          row(6, 50) +
          row(7, 40, { input_tokens: undefined }) +
          row(8, 30, { created_at: "yesterday" }) +
          row(9, 20) +
          row(10, 13);
        const brokenPath = writeConv(1, row(1, 100) + row(2, 90));
        assert.deepEqual(await runDefault(), [10]);
        writeConv(1, broken);
        const dryRun = JSON.parse(
          (
            await runMainInProcess(["--dry-run", brokenPath], {
              envOverrides: longEnv,
            })
          ).stdout,
        );
        assert.equal(dryRun.skipped_rows, 3);
        assert.deepEqual(
          dryRun.evaluations.map(
            (e: { step_index: number; reason: string | null }) => [
              e.step_index,
              e.reason,
            ],
          ),
          [
            [3, null],
            [5, "discontinuous"],
            [6, null],
            [9, "discontinuous"],
            [10, null],
          ],
        );
        const statusExcluded = async () =>
          JSON.parse(
            (await runMainInProcess(["--status"], { envOverrides: longEnv }))
              .stdout,
          ).recent.excluded_steps.discontinuous;
        assert.equal(await statusExcluded(), 2);
        assert.deepEqual(
          await runDefault(["--transcript", brokenPath]),
          [10, 10, 7],
        );
        assert.equal(await statusExcluded(), 2);
        // Settings changed since the cursor: all unsent pairs are excluded, later ones are sent
        const settingsPath = join(longDir, ".gemini/config/config.json");
        mkdirSync(join(longDir, ".gemini/config"), { recursive: true });
        writeFileSync(settingsPath, "{}", "utf8");
        const pending = broken + row(11, 9) + row(12, 5);
        writeConv(1, pending);
        assert.deepEqual(await runDefault(), []);
        writeConv(1, pending + row(13, 2));
        assert.deepEqual(await runDefault(), [3]);

        // Cursors updated within 60 minutes are kept beyond 64 conversations; an expired one is removed
        const crowded = readState(longState);
        const [cursorOf1] = Object.values(crowded.conversations).slice(-1);
        const otherId = (n: number) =>
          `33333333-2222-3333-4444-${String(n).padStart(12, "0")}`;
        for (let n = 0; n <= 70; n += 1) {
          crowded.conversations[otherId(n)] = {
            ...cursorOf1,
            updated_epoch: n === 0 ? nowSec - 3700 : nowSec + 60,
          } as unknown as { last_step_index: number };
        }
        writeFileSync(longState, JSON.stringify(crowded), "utf8");
        writeConv(1, pending + row(13, 2) + row(14, 1));
        assert.deepEqual(await runDefault(), [1]);
        const kept = Object.keys(readState(longState).conversations);
        assert.equal(kept.length, 72);
        assert.equal(kept.includes(otherId(0)), false);
      }

      // 9c. Install time: an invalid state is recreated and a valid one is kept byte for byte; responses from
      // before the install are not sent, and the first one after it is paired with the turn before
      {
        const home = join(tmpRoot, "install-home");
        const logs = join(
          home,
          ".gemini/antigravity-cli/brain",
          convId,
          ".system_generated/logs",
        );
        mkdirSync(logs, { recursive: true });
        const transcript = join(logs, "transcript.jsonl");
        const installedAt = nowSec - 100;
        const turns = (...offsets: number[]) =>
          writeFileSync(
            transcript,
            offsets
              .map(
                (offset, i) =>
                  `${JSON.stringify({
                    type: "PLANNER_RESPONSE",
                    step_index: i + 1,
                    created_at: iso(installedAt + offset),
                    model: "gpt-5-high",
                    input_tokens: 2000,
                    cache_read_tokens: 8000,
                  })}\n`,
              )
              .join(""),
            "utf8",
          );
        const install = (file: string) => {
          const realNow = Date.now;
          Date.now = () => installedAt * 1000;
          try {
            return prepareStateFile(file);
          } finally {
            Date.now = realNow;
          }
        };
        const emptyState = {
          version: 1,
          installed_epoch: installedAt,
          last_send: null,
          conversations: {},
        };

        const newState = join(home, "new/state.json");
        assert.equal(install(newState), "created");
        assert.deepEqual(readState(newState), emptyState);
        assert.equal(statSync(join(home, "new")).mode & 0o777, 0o700);
        assert.equal(statSync(newState).mode & 0o777, 0o600);

        // Every invalid state becomes the same bytes, so what is sent from them is checked once per mode
        const recreated = [
          JSON.stringify({ ...emptyState, last_send: undefined }),
          JSON.stringify({ ...emptyState, installed_epoch: undefined }),
          "{",
        ].map((content, i) => {
          const file = join(home, `state-${i}.json`);
          writeFileSync(file, content, "utf8");
          assert.equal(install(file), "recreated");
          assert.deepEqual(readState(file), emptyState);
          assert.equal(statSync(file).mode & 0o777, 0o600);
          return file;
        }) as [string, string, string];
        assert.deepEqual(
          recreated.map((file) => readFileSync(file, "utf8")),
          Array(3).fill(readFileSync(recreated[0], "utf8")),
        );
        for (const [i, args] of [
          ["--send", "--transcript", transcript],
          [],
        ].entries()) {
          const file = recreated[i] ?? assert.fail();
          const env = { AGY_HOME_DIR: home, EMBERCLINE_STATE_FILE: file };
          const run = async (cliArgs: string[]) =>
            (await runMainInProcess(cliArgs, { envOverrides: env })).stdout;
          const sentGaps = async () => {
            const before = receivedRequests.length;
            await run([...args, "--url", baseUrl]);
            return receivedRequests
              .slice(before)
              .flatMap(
                (r) =>
                  (r.body?.observations ?? []) as Array<{
                    gap_seconds: number;
                  }>,
              )
              .map((o) => o.gap_seconds);
          };

          turns(-20, -10, -1, 0);
          const { recent } = JSON.parse(await run(["--status"]));
          assert.equal(recent.pending_observations, 1);
          assert.deepEqual(recent.excluded_steps, {
            first_turn: 1,
            before_install: 2,
          });
          assert.deepEqual(
            JSON.parse(await run(["--dry-run", transcript])).evaluations.map(
              (e: { reason: string | null }) => e.reason,
            ),
            ["first_turn", "before_install", "before_install", null],
          );
          assert.deepEqual(await sentGaps(), [1]);

          const saved = readFileSync(file);
          assert.equal(install(file), "kept");
          assert.deepEqual(readFileSync(file), saved);
          assert.deepEqual(await sentGaps(), []);
          turns(-20, -10, -1, 0, 7);
          assert.deepEqual(await sentGaps(), [7]);

          // Registering the hook after sending (--no-hook, then a normal install) changes hooks.json:
          // the unsent turn is excluded once, and the next one is sent
          mkdirSync(join(home, ".gemini/config"), { recursive: true });
          writeFileSync(
            join(home, ".gemini/config/hooks.json"),
            JSON.stringify({ embercline: i }),
            "utf8",
          );
          turns(-20, -10, -1, 0, 7, 9);
          assert.deepEqual(await sentGaps(), []);
          turns(-20, -10, -1, 0, 7, 9, 12);
          assert.deepEqual(await sentGaps(), [3]);
        }
      }

      // 9d. --dry-run without a path: the same batches as the default mode sends at that moment,
      // without network access or writes
      {
        const home = join(tmpRoot, "preview-home");
        const stateFile = join(home, "state/state.json");
        const env = {
          AGY_HOME_DIR: home,
          EMBERCLINE_STATE_FILE: stateFile,
          EMBERCLINE_CONFIG_FILE: join(home, "config.json"),
          EMBERCLINE_URL: undefined,
        };
        const installedAt = nowSec - 1000;
        const otherId = "44444444-2222-3333-4444-555555555555";
        const writeConv = (id: string, lines: string[], mtime: number) => {
          const dir = join(
            home,
            ".gemini/antigravity-cli/brain",
            id,
            ".system_generated/logs",
          );
          mkdirSync(dir, { recursive: true });
          const file = join(dir, "transcript.jsonl");
          writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
          utimesSync(file, mtime, mtime);
        };
        const frozenMs = Date.now();
        const run = async (cliArgs: string[]) => {
          const realNow = Date.now;
          Date.now = () => frozenMs;
          try {
            const { stdout } = await runMainInProcess(cliArgs, {
              envOverrides: env,
            });
            return JSON.parse(stdout);
          } finally {
            Date.now = realNow;
          }
        };
        const listFiles = () =>
          readdirSync(home, { recursive: true, withFileTypes: true }).map(
            (e) => {
              const file = join(e.parentPath, e.name);
              const { mtimeMs, ino } = statSync(file);
              return [
                file,
                mtimeMs,
                ino,
                e.isFile() ? readFileSync(file, "utf8") : null,
              ];
            },
          );
        const preview = async (extra: string[] = []) => {
          const filesBefore = listFiles();
          const requestsBefore = totalRequests;
          const output = await run(["--dry-run", ...extra]);
          assert.equal(totalRequests, requestsBefore);
          assert.deepEqual(listFiles(), filesBefore);
          return output;
        };
        const sentBodies = async () => {
          const before = receivedRequests.length;
          await run(["--url", baseUrl]);
          return receivedRequests
            .slice(before)
            .filter((r) => r.method === "POST")
            .map((r) => ({ observations: r.body?.observations }));
        };

        mkdirSync(join(home, "state"), { recursive: true });
        writeFileSync(
          stateFile,
          JSON.stringify({
            version: 1,
            installed_epoch: installedAt,
            last_send: null,
            conversations: {},
          }),
          "utf8",
        );
        // One observation is already sent, so 65 remain after the cursor of this conversation
        writeConv(convId, rows.slice(0, 2), nowSec);
        assert.equal((await sentBodies()).length, 1);
        writeConv(convId, rows, nowSec);
        // Two turns from before the install, then two after it
        writeConv(
          otherId,
          [-20, -10, 10, 25].map((offset, i) =>
            JSON.stringify({
              type: "PLANNER_RESPONSE",
              step_index: i + 1,
              created_at: iso(installedAt + offset),
              model: "gpt-5-high",
              input_tokens: 2000,
              cache_read_tokens: 8000,
            }),
          ),
          nowSec - 5,
        );

        const { batches, ...summary } = await preview();
        assert.deepEqual(summary, {
          endpoint_url: null,
          evaluated_at: Math.floor(frozenMs / 1000),
          pending_observations: 67,
          excluded_steps: { first_turn: 1, before_install: 1 },
        });
        assert.deepEqual(
          batches.map(
            (b: { observations: unknown[] }) => b.observations.length,
          ),
          [2, 64, 1],
        );
        const text = JSON.stringify({ batches, ...summary });
        for (const secret of [
          convId,
          otherId,
          tmpRoot,
          "transcript",
          "step_index",
          computeLocalSettingsHash({ homeDir: home }),
        ]) {
          assert.equal(text.includes(secret), false, secret);
        }
        assert.equal((await run(["--status"])).recent.pending_observations, 67);

        const at = nowSec + 5;
        const later = await preview(["--url", baseUrl, "--now-epoch", `${at}`]);
        assert.equal(later.endpoint_url, baseUrl);
        assert.equal(later.evaluated_at, at);
        assert.equal(
          later.batches[0].observations[0].age_seconds,
          at - (installedAt + 10),
        );

        assert.deepEqual(await sentBodies(), batches);
        const drained = await preview();
        assert.deepEqual(drained.batches, []);
        assert.equal(drained.pending_observations, 0);
        assert.deepEqual(drained.excluded_steps, {});

        // Unsupported combinations stop before the invalid state file is read
        writeFileSync(stateFile, "{", "utf8");
        await assert.rejects(preview(), /re-run install\.sh/);
        for (const extra of [
          ["--conversation-id", convId],
          ["--settings-hash", "h"],
        ]) {
          await assert.rejects(preview(extra), /accepts only --url/);
        }
      }

      // 9e. --send delivers what other conversations could not send, stops at the first failure other than
      // HTTP 400, and includes a transcript outside brain/ once
      {
        const home = join(tmpRoot, "all-pending-home");
        const stateFile = join(home, "state.json");
        const env = {
          AGY_HOME_DIR: home,
          EMBERCLINE_STATE_FILE: stateFile,
          ANTIGRAVITY_CONVERSATION_ID: undefined,
        };
        const idOf = (name: string) =>
          `55555555-2222-3333-4444-${name.repeat(12)}`;
        // Each conversation is recognized by the gap of its only observation
        const writeConv = (name: string, gap: number, dir?: string) => {
          const logs =
            dir ??
            join(
              home,
              ".gemini/antigravity-cli/brain",
              idOf(name),
              ".system_generated/logs",
            );
          mkdirSync(logs, { recursive: true });
          const file = join(logs, "transcript.jsonl");
          const lines = [100 + gap, 100].map((ago, i) =>
            JSON.stringify({
              type: "PLANNER_RESPONSE",
              step_index: i + 1,
              created_at: iso(nowSec - ago),
              model: "gpt-5-high",
              input_tokens: 2000,
              cache_read_tokens: 8000,
            }),
          );
          writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
          utimesSync(file, nowSec - 100 + gap, nowSec - 100 + gap);
          return file;
        };
        const run = async (cliArgs: string[]) => {
          const before = receivedRequests.length;
          const requestsBefore = totalRequests;
          const error = await runMainInProcess([...cliArgs, "--url", baseUrl], {
            envOverrides: env,
          }).then(
            () => null,
            (err: Error) => err.message,
          );
          return {
            error,
            requests: totalRequests - requestsBefore,
            gaps: receivedRequests
              .slice(before)
              .flatMap(
                (r) =>
                  (r.body?.observations ?? []) as Array<{
                    gap_seconds: number;
                  }>,
              )
              .map((o) => o.gap_seconds),
          };
        };
        const sendArgsOf = (file: string) => ["--send", "--transcript", file];
        const send = (file: string, ...extra: string[]) =>
          run([...sendArgsOf(file), ...extra]);
        const pending = async () =>
          JSON.parse(
            (await runMainInProcess(["--status"], { envOverrides: env }))
              .stdout,
          ).recent.pending_observations;
        const refuse = () => {
          throw new TypeError("fetch failed");
        };
        const status = (code: number) => () =>
          Response.json({ error: "x" }, { status: code });

        try {
          // A fails to send; the next --send, for B, delivers both
          const fileA = writeConv("a", 11);
          rejectWith = refuse;
          assert.equal((await send(fileA)).requests, 1);
          rejectWith = null;
          assert.deepEqual((await send(writeConv("b", 22))).gaps, [11, 22]);
          assert.equal(await pending(), 0);

          // With C, D, and E unsent, a failure of the first POST ends the run
          writeConv("c", 33);
          writeConv("d", 44);
          const fileE = writeConv("e", 55);
          for (const [respond, httpStatus, cliArgs] of [
            [refuse, null, sendArgsOf(fileE)],
            [status(429), 429, sendArgsOf(fileE)],
            [status(503), 503, sendArgsOf(fileE)],
            [status(503), 503, []],
          ] as Array<[() => Response, number | null, string[]]>) {
            rejectWith = respond;
            const failed = await run(cliArgs);
            assert.equal(failed.requests, 1);
            assert.equal(failed.error === null, cliArgs.length > 0);
            const { last_send } = readState(stateFile);
            assert.equal(last_send?.http_status, httpStatus);
            assert.equal(last_send?.sent_count, 0);
          }

          // C is accepted before D fails: the cursor of C is saved, and E is not tried
          let posts = 0;
          const answerInOrder = (...responses: Array<typeof rejectWith>) => {
            posts = 0;
            onPost = () => {
              rejectWith = responses[posts] ?? null;
              posts += 1;
            };
          };
          answerInOrder(null, status(503));
          assert.deepEqual(await send(fileE), {
            error: null,
            requests: 2,
            gaps: [33],
          });
          const partial = readState(stateFile);
          assert.equal(partial.conversations[idOf("c")]?.last_step_index, 2);
          assert.equal(partial.conversations[idOf("d")]?.last_step_index, 1);
          assert.equal(partial.conversations[idOf("e")], undefined);
          assert.equal(partial.last_send?.http_status, 503);
          assert.equal(partial.last_send?.sent_count, 1);

          // HTTP 400 for D does not keep E from being sent, and is still reported
          answerInOrder(status(400));
          assert.deepEqual(await send(fileE), {
            error: statusLine,
            requests: 2,
            gaps: [55],
          });
          assert.equal(readState(stateFile).last_send?.result, "ok");
          onPost = null;
          rejectWith = null;

          // F, outside brain/, is sent once, with the others
          const fileF = writeConv("f", 66, join(home, "elsewhere"));
          const idArgs = (name: string) => ["--conversation-id", idOf(name)];
          assert.deepEqual((await send(fileF, ...idArgs("f"))).gaps, [44, 66]);
          assert.equal((await send(fileF, ...idArgs("f"))).requests, 0);

          // A path in brain/ is one conversation however it is written
          const file1 = writeConv("1", 77);
          const indirect = `${dirname(file1)}/../logs/transcript.jsonl`;
          assert.deepEqual((await send(indirect, ...idArgs("2"))).gaps, [77]);
          assert.equal((await send(file1)).requests, 0);

          // A given transcript that is missing or has no conversation ID fails after the others are sent
          for (const [name, gap, extra, message] of [
            ["3", 88, idArgs("4"), /ENOENT/],
            ["5", 99, [], /Cannot resolve lowercase conversation UUID/],
          ] as Array<[string, number, string[], RegExp]>) {
            writeConv(name, gap);
            const result = await send(join(home, "missing.jsonl"), ...extra);
            assert.match(result.error ?? "", message);
            assert.deepEqual(result.gaps, [gap]);
          }
        } finally {
          onPost = null;
          rejectWith = null;
        }
      }

      // scanTranscript rejects non-regular files
      assert.throws(
        () => scanTranscript(tmpRoot, { cursor: null, nowEpoch: nowSec }),
        /not a regular file/i,
      );
    } finally {
      globalThis.fetch = realFetch;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("installs, reinstalls, sends, and uninstalls at overridden paths without losing other hooks or a valid state, changing a default install, or evaluating path characters", async () => {
    const root = mkdtempSync(join(tmpdir(), "embercline-install-test-"));
    const installScript = join(process.cwd(), "client/install.sh");
    const home = join(root, "home");
    const shell = startShell({
      cwd: root,
      env: { PATH: process.env.PATH, HOME: home },
    });
    const received: { method?: string; url: string; count: number }[] = [];
    const realFetch = globalThis.fetch;
    // Replaces the network, for every request of this test
    globalThis.fetch = async (input, init) => {
      received.push({
        method: init?.method,
        url: String(input),
        count: JSON.parse(String(init?.body)).observations.length,
      });
      return Response.json({});
    };
    try {
      const origin = "http://127.0.0.1:8787";
      const other = join(root, "other 'place'");
      const installDir = join(
        other,
        `dir "q" $(touch pwned) \`touch pwned\` 's'`,
      );
      const config = join(other, "cfg/config.json");
      const hooks = join(other, "hooks.json");
      const state = join(other, "state/state.json");
      const kept = join(root, "kept");
      for (const dir of [home, join(other, "state"), kept]) {
        mkdirSync(dir, { recursive: true });
      }
      const otherHooks = { other: { Stop: [{ command: "keep me" }] } };
      writeFileSync(hooks, JSON.stringify(otherHooks), "utf8");
      writeFileSync(state, "not a state", "utf8");
      const record = join(other, "state/record-status.json");
      writeFileSync(record, "not a record", "utf8");
      const validRecord = JSON.stringify({
        version: 1,
        last_record: {
          attempted_epoch: 2,
          ok_epoch: 1,
          result: "http_error",
          http_status: 503,
          sent_count: 0,
        },
      });

      const snapshot = (dir: string) =>
        readdirSync(dir, { recursive: true, withFileTypes: true })
          .map((e) => ({ path: join(e.parentPath, e.name), file: e.isFile() }))
          .sort((a, b) => (a.path < b.path ? -1 : 1))
          .map(({ path, file }) => [path, file && readFileSync(path, "utf8")]);
      const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));
      const hookEntry = (command: string) => ({
        Stop: [{ type: "command", command, timeout: 5 }],
      });

      // The files of an install at the default paths
      const defaultInstallDir = join(home, ".local/share/embercline");
      const defaultHooks = join(home, ".gemini/config/hooks.json");
      const defaultConfig = join(home, ".config/embercline/config.json");
      for (const dir of [
        defaultInstallDir,
        dirname(defaultHooks),
        dirname(defaultConfig),
      ]) {
        mkdirSync(dir, { recursive: true });
      }
      for (const name of ["filter.mjs", "embercline-hook.mjs", "install.sh"]) {
        copyFileSync(join("client", name), join(defaultInstallDir, name));
      }
      writeFileSync(
        defaultConfig,
        JSON.stringify({ url: `${origin}/default` }),
      );
      writeFileSync(
        defaultHooks,
        JSON.stringify({ embercline: hookEntry("default hook") }),
      );
      prepareStateFile(join(home, ".local/state/embercline/state.json"));
      const homeBefore = snapshot(home);

      const installer = shQuote(installScript);
      // Runs the installer in the current shell; one definition serves every run in a script
      const defineInstaller = `installer() {\n${readFileSync(installScript, "utf8")}\n}\n`;
      const install = `sh ${installer} --url ${origin}/other/`;
      const sendPaths = `EMBERCLINE_CONFIG_FILE=${shQuote(config)} EMBERCLINE_STATE_FILE=${shQuote(state)}`;
      const allPaths = `EMBERCLINE_INSTALL_DIR=${shQuote(installDir)} ${sendPaths} AGY_HOOKS_FILE=${shQuote(hooks)}`;
      const fileState = (file: string) => {
        const { ino, mode, mtimeMs } = statSync(file);
        return { ino, mode, mtimeMs, text: readFileSync(file, "utf8") };
      };
      const hooksBefore = fileState(hooks);
      const firstOutput = await shell.run(
        `${shell.inProcess}${allPaths} ${install} --no-hook`,
      );
      const skippedLine =
        "embercline-install: skipped Stop hook registration (--no-hook)";
      assert.ok(firstOutput.includes(`\n${skippedLine}\n`), firstOutput);
      assert.deepEqual(fileState(hooks), hooksBefore);
      const firstState = readFileSync(state);
      assert.equal(existsSync(record), false);
      writeFileSync(record, validRecord);
      const output =
        firstOutput +
        (await shell.run(`${shell.inProcessFiles}${allPaths} ${install}`));
      // Only the first install replaced the invalid state; the second one kept it
      assert.equal(output.match(/recreated state file/g)?.length, 1);
      // The same holds for the record status file, which the first install removed
      assert.equal(output.split(`removed ${record} because`).length, 2);
      assert.equal(readFileSync(record, "utf8"), validRecord);
      assert.deepEqual(readJson(config), {
        url: `${origin}/other`,
      });
      const hookCommand = `${sendPaths} node ${shQuote(join(installDir, "embercline-hook.mjs"))} --hook`;
      assert.deepEqual(readJson(hooks), {
        ...otherHooks,
        embercline: hookEntry(hookCommand),
      });
      for (const file of [config, hooks, state]) {
        assert.equal(statSync(file).mode & 0o777, 0o600);
      }
      assert.deepEqual(readFileSync(state), firstState);

      // --no-hook removes only a registered embercline.
      // Functions stand in for the commands that place the scripts, which are already installed.
      const noHookDir = join(kept, "no-hook");
      mkdirSync(noHookDir);
      const [emptyHooks, invalidHooks, arrayHooks] = ["", "{", "[]"].map(
        (text, i) => {
          const file = join(noHookDir, `${i}.json`);
          writeFileSync(file, text, { mode: 0o644 });
          return file;
        },
      ) as [string, string, string];
      const missingHooks = join(noHookDir, "missing/hooks.json");
      const emptyBefore = fileState(emptyHooks);
      const registered = readFileSync(hooks);
      const noHookRuns = [hooks, missingHooks, emptyHooks].map(
        (file) =>
          `(${allPaths} AGY_HOOKS_FILE=${shQuote(file)}; installer --url ${origin}/other/ --no-hook) 2>&1; echo "exit $?"`,
      );
      const noHookOutput = await shell.run(`${shell.node}${defineInstaller}
mkdir() { :; }; chmod() { :; }; mv() { :; }; awk() { :; }
curl() { for f; do :; done; echo x >"$f"; }
set +e
${noHookRuns.join("\n")}`);
      const [removed = "", ...skipped] =
        noHookOutput.split(/(?<=^exit \d+\n)/m);
      const automatic = "embercline-install: observations are not sent";
      assert.ok(
        removed.includes(
          `\nembercline-install: removed Stop hook from ${hooks} (--no-hook)\n${automatic}`,
        ),
        removed,
      );
      assert.ok(removed.endsWith("\nexit 0\n"), removed);
      assert.deepEqual(readJson(hooks), otherHooks);
      // The install has already loaded this file, so its module is not read again
      const installedHook = await import(
        pathToFileURL(join(installDir, "embercline-hook.mjs")).href
      );
      const runInstalled = (args: string[], env: NodeJS.ProcessEnv) =>
        asNode(args, env, assert.fail, () => installedHook.runMain(args));
      const stoppedStatus = await runInstalled(["--status"], {
        PATH: process.env.PATH,
        HOME: home,
        EMBERCLINE_CONFIG_FILE: config,
        EMBERCLINE_STATE_FILE: state,
        AGY_HOOKS_FILE: hooks,
      });
      assert.equal(
        JSON.parse(stoppedStatus.stdout).stop_hook_registered,
        false,
      );
      assert.equal(skipped.length, 2);
      for (const text of skipped) {
        assert.ok(text.includes(`\n${skippedLine}\n${automatic}`), text);
        assert.ok(text.endsWith("\nexit 0\n"), text);
      }
      assert.equal(existsSync(dirname(missingHooks)), false);
      assert.deepEqual(fileState(emptyHooks), emptyBefore);

      writeFileSync(hooks, registered);

      // A path override that is not absolute stops every mode before anything changes.
      // Run in subshells of one shell to save process starts; nothing listens on port 1.
      const refusedUrl = "--url http://127.0.0.1:1";
      const rejected = [
        ["EMBERCLINE_INSTALL_DIR", "lib"],
        ["EMBERCLINE_CONFIG_FILE", "./a"],
        ["EMBERCLINE_STATE_FILE", "../a"],
        ["AGY_HOOKS_FILE", "~/a"],
      ].flatMap(([name, value]) =>
        [refusedUrl, `${refusedUrl} --no-hook`, "--uninstall"].map((args) => ({
          run: `if (${allPaths} ${name}='${value}'; installer ${args}) 2>&1 >/dev/null; then echo accepted; fi`,
          error: `embercline-install: ${name} must be an absolute path (starting with /): ${value}\n`,
        })),
      );
      // --no-hook also refuses a hooks file that is not a JSON object.
      // Without node, or when its first script fails, the install stops with exit 1.
      // The node function prints that script instead of starting a process.
      const stopped = (setup: string, option = "") =>
        `set +e; (${allPaths}; ${setup}; installer ${refusedUrl} ${option}) 2>&1; echo "exit $?"`;
      const refusedHooks = [
        { file: invalidHooks, problem: "hooks file is not valid JSON" },
        { file: arrayHooks, problem: "hooks file is not a JSON object" },
      ];
      const installed = snapshot(root);
      const refusals = await shell.run(`${defineInstaller}cd ${shQuote(kept)}
${rejected.map((r) => r.run).join("\n")}
${refusedHooks.map(({ file }) => stopped(`AGY_HOOKS_FILE=${shQuote(file)}\n${shell.node}:`, "--no-hook")).join("\n")}
${stopped("PATH=/nonexistent")}
${stopped(`node() { printf '%s\\n' "$2" >&2; return 1; }`)}`);
      const expectedRefusals = `${rejected.map((r) => r.error).join("")}${refusedHooks
        .map(
          ({ file, problem }) =>
            `embercline-install: ${problem}: ${file}\nembercline-install: nothing was changed; fix the file and run the install again\nexit 1\n`,
        )
        .join(
          "",
        )}embercline-install: node (>= 22) is required but not found in PATH
exit 1
`;
      assert.equal(
        refusals.slice(0, expectedRefusals.length),
        expectedRefusals,
      );
      assert.deepEqual(snapshot(root), installed);
      const checkScript = refusals.slice(expectedRefusals.length);
      assert.ok(checkScript.endsWith("\nexit 1\n"));

      // The first script refuses a Node.js version below 22 before it reads anything else
      const checkVersion = (node: string) => {
        let stderr = "";
        const stop = new Error("exit");
        const env = new Proxy({} as Record<string, string>, {
          get: () => {
            throw new Error("accepted");
          },
        });
        try {
          runInNewContext(checkScript.slice(0, -"exit 1\n".length), {
            process: {
              versions: { node },
              env,
              stderr: {
                write: (text: string) => {
                  stderr += text;
                },
              },
              exit: (code: number) => {
                stderr += `exit ${code}`;
                throw stop;
              },
            },
          });
        } catch (err) {
          return err === stop ? stderr : (err as Error).message;
        }
        return "finished";
      };
      for (const version of ["20.19.5", "21.7.3"]) {
        assert.equal(
          checkVersion(version),
          `embercline-install: Node.js >= 22 is required (found v${version})\nexit 1`,
        );
      }
      for (const version of ["22.0.0", "24.0.0"]) {
        assert.equal(checkVersion(version), "accepted");
      }

      // Both installs print the same commands, which run as printed in a shell without the overrides
      const printed = (label: string) => {
        const commands = output
          .split("\n")
          .filter((line) => line.includes(label))
          .map((line) => line.slice(line.indexOf(label) + label.length));
        assert.equal(commands.length, 1, label);
        return commands[0] ?? "";
      };
      const statusCommand = printed("to check delivery after a turn: ");
      const uninstallCommand = printed("to stop sending and uninstall: ");
      assert.equal(printed("to check local status: "), statusCommand);
      assert.equal(printed("to uninstall: "), uninstallCommand);

      const transcriptPath = join(kept, "transcript.jsonl");
      const installedAt = readJson(state).installed_epoch;
      writeFileSync(
        transcriptPath,
        [0, 1]
          .map(
            (offset) =>
              `${JSON.stringify({
                type: "PLANNER_RESPONSE",
                step_index: offset + 1,
                created_at: new Date(
                  (installedAt + offset) * 1000,
                ).toISOString(),
                model: "gpt-5-high",
                input_tokens: 2000,
                cache_read_tokens: 8000,
              })}\n`,
          )
          .join(""),
        "utf8",
      );
      const hookInput = JSON.stringify({
        transcriptPath,
        conversationId: "11111111-2222-3333-4444-555555555555",
      });
      // A node function prints what the registered command gives it, stdin included;
      // the installed file then runs with it, and so does the sender that it starts detached.
      const hookCall = await shell.run(
        `node() { IFS= read -r input || :; printf '\\0%s' "$EMBERCLINE_CONFIG_FILE" "$EMBERCLINE_STATE_FILE" "$input" "$@"; }
printf %s ${shQuote(hookInput)} | ${hookCommand}`,
      );
      const [
        ,
        hookConfig,
        hookState,
        input = "",
        hookScript = "",
        ...hookArgs
      ] = hookCall.split("\0");
      assert.equal(hookScript, join(installDir, "embercline-hook.mjs"));
      const spawned: Array<{
        file: string;
        args: string[];
        options: SpawnOptions;
        unref: boolean;
      }> = [];
      const realSpawn = childProcess.spawn;
      const realStdin = Object.getOwnPropertyDescriptor(process, "stdin");
      assert.ok(realStdin);
      childProcess.spawn = ((
        file: string,
        args: string[],
        options: SpawnOptions,
      ) => {
        const call = {
          file,
          args,
          options: { ...options, env: options.env && { ...options.env } },
          unref: false,
        };
        spawned.push(call);
        return {
          on() {},
          unref() {
            call.unref = true;
          },
        };
      }) as unknown as typeof childProcess.spawn;
      syncBuiltinESMExports();
      Object.defineProperty(process, "stdin", {
        value: Readable.from([Buffer.from(input, "utf8")]),
        configurable: true,
      });
      const hookRun = await runInstalled(hookArgs, {
        PATH: process.env.PATH,
        HOME: home,
        EMBERCLINE_CONFIG_FILE: hookConfig,
        EMBERCLINE_STATE_FILE: hookState,
      }).finally(() => {
        childProcess.spawn = realSpawn;
        syncBuiltinESMExports();
        Object.defineProperty(process, "stdin", realStdin);
      });
      assert.deepEqual(hookRun, { status: 0, stdout: "{}\n", stderr: "" });
      const [sender] = spawned;
      assert.ok(sender && spawned.length === 1);
      const { env: senderEnv, ...senderOptions } = sender.options;
      assert.ok(senderEnv, "the sender is started without env");
      assert.deepEqual(senderOptions, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      assert.equal(sender.unref, true);
      assert.equal(sender.file, process.execPath);
      const [senderScript = "", ...senderArgs] = sender.args;
      assert.equal(realpathSync(senderScript), realpathSync(hookScript));
      assert.deepEqual(received, []);
      const sent = await runInstalled(senderArgs, senderEnv);
      assert.equal(sent.status, 0, sent.stderr);
      assert.notEqual(
        readJson(state).last_send,
        null,
        "the sender did not update the state",
      );
      assert.equal(existsSync(`${state}.lock`), false);
      assert.deepEqual(received, [
        {
          method: "POST",
          url: `${origin}/other/api/v1/observations`,
          count: 1,
        },
      ]);

      // A node function prints the paths and arguments that the status command
      // gives it; the installed file then runs with them.
      const statusCall = await shell.run(
        `node() { printf '\\0%s' "$EMBERCLINE_CONFIG_FILE" "$EMBERCLINE_STATE_FILE" "$AGY_HOOKS_FILE" "$@"; }
${statusCommand}`,
      );
      const [, configArg, stateArg, hooksArg, script = "", ...statusArgs] =
        statusCall.split("\0");
      assert.equal(script, join(installDir, "embercline-hook.mjs"));
      const statusRun = await runEntry(script, statusArgs, {
        PATH: process.env.PATH,
        HOME: home,
        EMBERCLINE_CONFIG_FILE: configArg,
        EMBERCLINE_STATE_FILE: stateArg,
        AGY_HOOKS_FILE: hooksArg,
      });
      assert.equal(statusRun.status, 0, statusRun.stderr);
      const status = JSON.parse(statusRun.stdout);
      assert.equal(status.endpoint_url, `${origin}/other`);
      assert.equal(status.stop_hook_registered, true);
      assert.deepEqual(status.last_send, readJson(state).last_send);
      assert.deepEqual(status.last_record, readJson(record).last_record);

      // Temporary files left by interrupted runs
      const leftover = "1.0123456789abcdef.tmp";
      for (const prefix of [
        join(other, "state/.state.json"),
        join(other, "state/.state.json.lock"),
        join(other, "state/.record-status.json"),
        join(other, "state/.record-conversations.json"),
        join(other, "state/.record-conversations.json.lock"),
        config,
        join(installDir, "filter.mjs"),
        join(installDir, "embercline-hook.mjs"),
        join(installDir, "install.sh"),
      ]) {
        writeFileSync(`${prefix}.${leftover}`, "");
      }
      writeFileSync(join(installDir, `install.sh.${leftover}.marked`), "");
      writeFileSync(join(other, "state/record-conversations.json"), "");
      writeFileSync(join(other, "state/record-conversations.json.lock"), "");
      await shell.run(shell.inProcessFiles + uninstallCommand);
      assert.deepEqual(readJson(hooks), otherHooks);
      // Installed files, config, and state are gone; nothing was created by the characters in the path
      assert.deepEqual(readdirSync(other), ["hooks.json"]);
      assert.deepEqual(readdirSync(root).sort(), [
        "home",
        "kept",
        "other 'place'",
      ]);
      assert.deepEqual(snapshot(home), homeBefore);
    } finally {
      await shell.close();
      globalThis.fetch = realFetch;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
