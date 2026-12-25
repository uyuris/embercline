import assert from "node:assert/strict";
import childProcess, { type SpawnOptions, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  join,
  normalize,
  relative,
  resolve,
} from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { type Duplex, Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import {
  acquireStateLock,
  buildConversationTurn,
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
  runMain,
  supportsEnvProxy,
} from "../client/embercline-hook.mjs";
import {
  BASE_MODEL_RE as CLIENT_BASE_MODEL_RE,
  EFFORT_SUFFIX_RE as CLIENT_EFFORT_SUFFIX_RE,
  MIN_PREVIOUS_TOTAL_INPUT_TOKENS as CLIENT_MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
  classifyContextTokensBand as clientClassifyContextTokensBand,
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
  classifyContextTokensBand,
  EFFORT_SUFFIX_RE,
  MAX_BATCH_OBSERVATIONS,
  MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
  normalizeBaseModel,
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
  SOURCE_SEND_LIMIT,
  SOURCE_WINDOW_MS,
  SourceSendLimiter,
} from "../src/rate-limit.ts";
import {
  buildWeatherSnapshot,
  createEmptyRingSlots,
  MAX_ACTIVE_KEYS,
  MIN_PUBLIC_SERIES_SAMPLES,
  parseMinSeriesSamples,
  RING_SLOT_COUNT,
  type RingSlot,
  recordRingObservations,
} from "../src/ring-aggregator.ts";
import type {
  CoarseRegion,
  Env,
  InvalidObservationsBody,
  NormalizedObservation,
  ObservationResponse,
  WeatherSnapshot,
} from "../src/types.ts";
import {
  DAILY_WRITE_CAP,
  EmberclineWeatherDO,
  MONTHLY_WRITE_CAP,
  type WeatherDOOptions,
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
import {
  canRefreshImmediately,
  isSnapshotStale,
} from "../web/src/refresh-policy.ts";
import { parseWeatherSnapshot } from "../web/src/types.ts";

const tests: Array<[name: string, run: () => void | Promise<void>]> = [];
const test = (...entry: (typeof tests)[number]) => {
  tests.push(entry);
};

/** Runs the tests one after another. The first failure, or a test that never ends, exits with 1. */
async function runTests() {
  let running: string | null = null;
  // Written to the descriptor, because a test may have replaced process.stderr.write
  const report = (reason: string) =>
    fs.writeSync(2, `FAILED: ${running}\n${reason}\n`);
  // Longer than the limits of the gate, which stops the test before this does
  const { exit } = process;
  setTimeout(() => {
    report("the test did not end within 60 seconds");
    running = null;
    exit(1);
  }, 60_000).unref();
  process.on("exit", () => {
    if (running !== null) {
      report("the process ended before the test did");
      process.exitCode = 1;
    }
  });
  for (const [name, run] of tests) {
    running = name;
    try {
      await run();
    } catch (err) {
      report(inspect(err));
      running = null;
      process.exit(1);
    }
  }
  running = null;
  process.stdout.write(`${tests.length} tests passed\n`);
}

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
    process.stdout.write = ((chunk: string | Uint8Array) => {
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

interface MemoryNode {
  kind: "file" | "directory" | "link";
  ino: number;
  mode: number;
  mtimeMs: number;
  /** The contents, or the target of a link */
  data: Buffer;
}

/**
 * Replaces node:fs with files in memory for every path in the returned `root`, because creating,
 * linking, renaming, and removing files costs more than the work of most runs. Other paths stay on
 * the disk. Calls that the client and these tests do not make are not implemented.
 */
function memoryFiles() {
  const root = "/embercline-memory";
  const nodes = new Map<string, MemoryNode>();
  const open = new Map<number, MemoryNode>();
  let created = 0;
  const fail = (code: string, path: string) => {
    // Without the stack, which costs more than the rest of the call
    const { stackTraceLimit } = Error;
    Error.stackTraceLimit = 0;
    const error = Object.assign(new Error(`${code}: ${path}`), { code });
    Error.stackTraceLimit = stackTraceLimit;
    throw error;
  };
  const add = (path: string, kind: MemoryNode["kind"], mode: number) => {
    if (dirname(path) !== "/" && nodes.get(dirname(path)) === undefined) {
      fail("ENOENT", path);
    }
    created += 1;
    const node = { kind, ino: created, mode, data: Buffer.alloc(0) };
    nodes.set(path, { ...node, mtimeMs: Date.now() });
    return nodes.get(path) as MemoryNode;
  };
  const follow = (path: string): string => {
    const node = nodes.get(path);
    return node?.kind === "link"
      ? follow(resolve(dirname(path), node.data.toString()))
      : path;
  };
  const get = (path: string) =>
    nodes.get(path) ?? (fail("ENOENT", path) as never);
  const getFile = (path: string | number) => {
    const node = typeof path === "number" ? open.get(path) : get(follow(path));
    assert.ok(node);
    return node.kind === "file" ? node : (fail("EISDIR", `${path}`) as never);
  };
  const within = (path: string) =>
    [...nodes.keys()].filter((other) => other.startsWith(`${path}/`));
  const stat = (node: MemoryNode) => ({
    ...node,
    dev: -1,
    size: node.data.length,
    isFile: () => node.kind === "file",
    isDirectory: () => node.kind === "directory",
    isSymbolicLink: () => node.kind === "link",
  });
  const lstatSync = (path: string, options?: { throwIfNoEntry?: boolean }) =>
    options?.throwIfNoEntry === false && !nodes.has(path)
      ? undefined
      : stat(get(path));
  const inMemory = {
    existsSync: (path: string) => nodes.has(follow(path)),
    lstatSync,
    statSync: (path: string, options?: { throwIfNoEntry?: boolean }) =>
      lstatSync(follow(path), options),
    realpathSync(path: string) {
      get(follow(path));
      return follow(path);
    },
    readFileSync(path: string | number, encoding?: BufferEncoding) {
      const { data } = getFile(path);
      return encoding === undefined
        ? Buffer.from(data)
        : data.toString(encoding);
    },
    writeFileSync(
      path: string,
      data: string | Buffer,
      options?: { mode?: number } | string,
    ) {
      const mode = typeof options === "object" ? options.mode : undefined;
      const target = follow(path);
      const node = nodes.has(target)
        ? getFile(target)
        : add(target, "file", mode ?? 0o644);
      node.data = Buffer.from(data as string);
      node.mtimeMs = Date.now();
    },
    openSync(path: string) {
      created += 1;
      const fd = 1_000_000 + created;
      open.set(fd, get(follow(path)));
      return fd;
    },
    fstatSync: (fd: number) => stat(open.get(fd) ?? assert.fail()),
    readSync: (
      fd: number,
      chunk: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => getFile(fd).data.copy(chunk, offset, position, position + length),
    closeSync(fd: number) {
      assert.ok(open.delete(fd));
    },
    mkdirSync(
      path: string,
      {
        recursive = false,
        mode = 0o755,
      }: { recursive?: boolean; mode?: number } = {},
    ) {
      if (nodes.has(path)) {
        return recursive ? undefined : fail("EEXIST", path);
      }
      if (recursive && dirname(path) !== "/") {
        inMemory.mkdirSync(dirname(path), { recursive, mode });
      }
      add(path, "directory", mode);
    },
    readdirSync(
      path: string,
      options: { recursive?: boolean; withFileTypes?: boolean } = {},
    ) {
      get(path);
      const entries = within(path).filter(
        (other) => options.recursive || dirname(other) === path,
      );
      return entries.map((other) =>
        options.withFileTypes
          ? {
              ...stat(get(other)),
              name: basename(other),
              parentPath: dirname(other),
            }
          : relative(path, other),
      );
    },
    symlinkSync(target: string, path: string) {
      add(path, "link", 0o755).data = Buffer.from(target);
    },
    linkSync(path: string, other: string) {
      if (nodes.has(other)) {
        fail("EEXIST", other);
      }
      nodes.set(other, get(path));
    },
    renameSync(path: string, target: string) {
      const node = get(path);
      if (nodes.get(target)?.kind === "directory") {
        fail("EISDIR", target);
      }
      nodes.set(target, node);
      nodes.delete(path);
    },
    rmSync(
      path: string,
      {
        force = false,
        recursive = false,
      }: { force?: boolean; recursive?: boolean } = {},
    ) {
      if (nodes.get(path)?.kind === "directory") {
        if (!recursive) {
          fail("ERR_FS_EISDIR", path);
        }
        for (const other of within(path)) {
          nodes.delete(other);
        }
      }
      if (!nodes.delete(path) && !force) {
        fail("ENOENT", path);
      }
    },
    utimesSync(path: string, _: number, mtime: number | Date) {
      get(path).mtimeMs =
        Number(mtime) * (typeof mtime === "number" ? 1000 : 1);
    },
  };
  const real = Object.fromEntries(
    Object.keys(inMemory).map((name) => [name, fs[name as keyof typeof fs]]),
  );
  for (const [name, call] of Object.entries(inMemory)) {
    const onDisk = real[name] as (...args: unknown[]) => unknown;
    Object.assign(fs, {
      [name]: (...args: unknown[]) => {
        // The target of a new symbolic link may be relative, so its place decides
        const path = args[name === "symlinkSync" ? 1 : 0];
        const mine =
          typeof path === "string"
            ? path.startsWith(root)
            : open.has(path as number);
        if (!mine) {
          return onDisk(...args);
        }
        const [first, ...rest] =
          typeof path === "string" && name !== "symlinkSync"
            ? [normalize(path), ...args.slice(1)]
            : args;
        return (call as (...args: unknown[]) => unknown)(first, ...rest);
      },
    });
  }
  syncBuiltinESMExports();
  inMemory.mkdirSync(root);
  return {
    root,
    /** The lock files and the temporary files of the client that still exist */
    temporary: () =>
      [...nodes.keys()].filter((path) =>
        /\.lock$|\.\d+\.[0-9a-f]{16}\.tmp$/.test(path),
      ),
    restore() {
      Object.assign(fs, real);
      syncBuiltinESMExports();
    },
  };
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

const words = (line: string) => line.split(" ");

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

/** The commands that a test answers in this process after they ran once as the real ones. */
const FILE_COMMANDS = words("cp mv chmod mkdir dirname ln readlink rm rmdir");

/** Does what a file command does, and returns its status and its output. */
function runFileCommand([command, ...args]: string[], umask: number) {
  const [first = "", second = ""] = args;
  if (command === "rm" && first === "-f") {
    for (const path of args.slice(1)) {
      rmSync(path, { force: true });
    }
  } else if (command === "rmdir" && args.length === 1) {
    try {
      rmdirSync(first);
    } catch {
      return "1\n";
    }
  } else if (command === "readlink" && args.length === 1) {
    return `0\n${readlinkSync(first)}`;
  } else if (command === "ln" && first === "-s" && args.length === 3) {
    symlinkSync(second, args[2] ?? "");
  } else if (args.length !== 2) {
    assert.fail(`${command} ${args.join(" ")}`);
  } else if (command === "cp") {
    copyFileSync(first, second);
    chmodSync(second, statSync(first).mode & 0o777 & ~umask);
  } else if (command === "mv") {
    renameSync(first, second);
  } else if (command === "chmod") {
    chmodSync(second, Number.parseInt(first, 8));
  } else if (command === "mkdir" && first === "-p") {
    mkdirSync(second, { recursive: true, mode: 0o777 & ~umask });
  } else if (command === "dirname" && first === "--") {
    return `0\n${dirname(second)}`;
  } else {
    assert.fail(`${command} ${args.join(" ")}`);
  }
  return "0\n";
}

/**
 * Starts shells that run every script given to `run` in a fresh subshell with `set -e`.
 *
 * `start` starts one with `$0` set to `script`. In its scripts, `sh <file>` reads the file in the
 * shell itself, so `$0` is right only for `script`. Each `node -e <script>` runs in this process,
 * with the directory and variables that node would inherit, and so does every file command except
 * for the first one of its name. `evaluated` lists the scripts given to `node -e`, in order.
 */
function shells({ cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }) {
  const dir = mkdtempSync(join(tmpdir(), "embercline-shell-"));
  const file = (part: string) => join(dir, part);
  const evaluated: string[] = [];
  const ran = new Set<string>();
  const closes: Array<() => Promise<unknown>> = [];

  const start = (script: string) => {
    const child = spawn(
      "sh",
      [
        "-c",
        `sh() { script=$1; shift; . "$script"; }
node() {
  { printf '%s\\0' node "$@"; pwd; printf '\\0'; export -p; printf '\\4\n'; } >&3
  read -r go <&3 || exit 1
  . ${shQuote(file("reply"))}
}
answer_files() {
  { printf '%s\\0' files "$@"; umask; printf '\\4\n'; } >&3
  read -r status <&3 && IFS= read -r output <&3 || exit 1
  if [ "$status" = real ]; then command "$@"; return; fi
  if [ -n "$output" ]; then printf '%s\n' "$output"; fi
  return "$status"
}
${FILE_COMMANDS.map((name) => `${name}() { answer_files ${name} "$@"; }`).join("\n")}
while read -r go <&3; do
  (set -e; . "$1/script") >"$1/stdout" 2>"$1/stderr"
  printf '%s\\4\n' "$?" >&3
done`,
        script,
        dir,
      ],
      { cwd, env, stdio: ["ignore", "inherit", "inherit", "pipe"] },
    );
    const exit = once(child, "exit");
    const channel = child.stdio[3] as Duplex;
    channel.setEncoding("utf8");
    closes.push(() => {
      channel.end();
      return exit;
    });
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
    const answerNode = async (
      args: string[],
      cwd: string,
      exported: string,
    ) => {
      const [flag, script] = args;
      assert.ok(flag === "-e" && script && args.length === 2, args.join(" "));
      evaluated.push(script);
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
    };
    /** Runs a script and returns its stdout. */
    return async (script: string) => {
      writeFileSync(file("script"), script);
      channel.write("\n");
      let message = await nextMessage();
      while (message.includes("\0")) {
        const [kind, ...fields] = message.split("\0");
        if (kind === "node") {
          const [cwd = "", exported = ""] = fields.splice(-2);
          await answerNode(fields, cwd, exported);
          channel.write("\n");
        } else {
          const umask = Number.parseInt(fields.pop() ?? "", 8);
          const [command = ""] = fields;
          channel.write(
            `${ran.has(command) ? runFileCommand(fields, umask) : "real\n"}\n`,
          );
          ran.add(command);
        }
        message = await nextMessage();
      }
      assert.equal(message, "0", readFileSync(file("stderr"), "utf8"));
      return readFileSync(file("stdout"), "utf8");
    };
  };
  return {
    start,
    evaluated,
    async close() {
      await Promise.all(closes.map((close) => close()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const observation = { model: "gpt-5", gap_seconds: 60, cache_hit: true };
const rawTokens = {
  previous_total_input_tokens: 10_000,
  total_input_tokens: 30_000,
};
const invalidModels = [
  "",
  "a",
  "a".repeat(65),
  "-bad",
  "bad-",
  "model/1",
  "model name",
  "-high",
  "a-low",
];

/** What a scan of a transcript returns when it read `responses` without a gap */
const scanOf = (
  responses: SyntheticResponse[],
  settingsChangeSteps: number[] = [],
) => ({ responses, settingsChangeSteps, truncated: false, regenerated: false });

test("extracts consecutive pairs, enforces all self-inflicted exclusions, and classifies 50% boundary", () => {
  // The client and the server share the bands
  for (const [previous, band] of [
    [0, "0_32k"],
    [31_999, "0_32k"],
    [32_000, "32k_128k"],
    [127_999, "32k_128k"],
    [128_000, "128k_256k"],
    [255_999, "128k_256k"],
    [256_000, "256k_plus"],
  ] as const) {
    assert.equal(clientClassifyContextTokensBand(previous), band);
    assert.equal(classifyContextTokensBand(previous), band);
  }

  type Cursor = Parameters<typeof evaluateTranscriptPairs>[1]["cursor"];
  type Turn = [
    step: number,
    seconds: number,
    model: string,
    input: number,
    read: number,
  ];
  const base = 1_760_000_000;
  const responsesOf = (turns: Turn[]) =>
    turns.map(([step, seconds, ...rest]) =>
      makeResponse(step, base + seconds, ...rest),
    );
  const evaluate = (
    turns: Turn[],
    now: number,
    cursor: Cursor = null,
    currentSettingsHash = "hash-a",
    settingsChangeSteps: number[] = [],
  ) =>
    evaluateTranscriptPairs(scanOf(responsesOf(turns), settingsChangeSteps), {
      cursor,
      currentSettingsHash,
      nowEpoch: base + now,
    });
  type Result = ReturnType<typeof evaluate>;
  const reasonsOf = ({ evaluations }: Result) =>
    evaluations.map((e) => {
      assert.equal(e.accepted, e.reason === null);
      return [e.step_index, e.reason];
    });
  const cursorAt = (step: number, seconds: number, model: string): Cursor => ({
    last_step_index: step,
    last_epoch: base + seconds,
    last_model: model,
    last_total_tokens: 10_000,
    last_settings_hash: "hash-a",
    updated_epoch: base + seconds,
  });

  const [medium, high] = ["gemini-4-neon-medium", "gemini-4-neon-high"];
  const opus = "claude-opus-5-high";
  const result = evaluate(
    [
      [1, 0, medium, 10000, 0],
      // Exactly 50% is a miss, and just above it is a hit
      [2, 60, medium, 5000, 5000],
      [3, 120, medium, 4999, 5001],
      // Another effort is another model
      [4, 180, high, 2000, 9000],
      // The settings changed at step 5
      [6, 240, high, 2000, 9000],
      [7, 300, high, 2000, 8000],
      [8, 299, high, 1000, 9000],
      [9, 360, high, 0, 0],
      [10, 420, opus, 2500, 7500],
      [11, 480, opus, 2500, 7500],
      [12, 540, "bad/model", 2500, 7500],
      [13, 580, "bad/model", 2500, 7500],
    ],
    600,
    null,
    "hash-a",
    [5],
  );
  assert.deepEqual(reasonsOf(result), [
    [1, "first_turn"],
    [2, null],
    [3, null],
    [4, "model_mismatch"],
    [6, "user_settings_change"],
    [7, "input_tokens_decreased"],
    [8, "gap_out_of_range"],
    [9, "input_tokens_decreased"],
    [10, "model_mismatch"],
    [11, null],
    [12, "model_mismatch"],
    [13, "unsupported_model"],
  ]);
  const sent = {
    model: "gemini-4-neon",
    gap_seconds: 60,
    context_tokens_band: "0_32k",
  };
  assert.deepEqual(result.observations, [
    { ...sent, age_seconds: 540, cache_hit: false },
    { ...sent, age_seconds: 480, cache_hit: true },
    { ...sent, model: "claude-opus-5", age_seconds: 120, cache_hit: true },
  ]);

  // Hits are judged against the previous turn's total, read in one scan or restored from the cursor
  const growing: Turn[] = [
    [1, 0, "gpt-5", 11577, 0],
    [2, 10, "gpt-5", 30661 - 11578, 11578],
    [3, 20, "gpt-5", 40000 - 15330, 15330],
    [4, 30, "gpt-5", 50000 - 20000, 20000],
    [5, 40, "gpt-5", 60000 - 25001, 25001],
  ];
  const continuous = evaluate(growing, 40);
  assert.deepEqual(
    continuous.observations.map((o) => [o.cache_hit, o.context_tokens_band]),
    [
      [true, "0_32k"],
      [false, "0_32k"],
      [false, "32k_128k"],
      [true, "32k_128k"],
    ],
  );
  assert.deepEqual(
    growing.slice(1).flatMap((_, i) => {
      const cursor = continuous.plan[i]?.cursor ?? null;
      return evaluate(growing.slice(i, i + 2), 40, cursor).observations;
    }),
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
      const turns: Turn[] = [
        [1, 0, "gpt-5", previous, 0],
        [2, 10, "gpt-5", 10_000 - read, read],
        [3, 30, "gpt-5", 9999, 5001],
      ];
      const whole = evaluate(turns, 40);
      assert.deepEqual(reasonsOf(whole), [
        [1, "first_turn"],
        [2, reason],
        [3, null],
      ]);
      assert.deepEqual(
        whole.observations.map((o) => [o.gap_seconds, o.cache_hit]),
        [...(reason === null ? [[10, read > 0]] : []), [20, true]],
      );
      for (const count of [1, 2]) {
        const cursor = whole.plan[count - 1]?.cursor ?? assert.fail();
        const resumed = evaluate(turns, 40, cursor);
        assert.deepEqual(resumed.evaluations, whole.evaluations.slice(count));
        assert.deepEqual(resumed.nextCursor, whole.nextCursor);
      }
    }
  }
  // A decrease is reported before a short input, and a short input before the gap
  assert.deepEqual(
    reasonsOf(
      evaluate(
        [
          [1, 0, "gpt-5", 3000, 0],
          [2, 10, "gpt-5", 2000, 0],
          [3, 5, "gpt-5", 9000, 0],
        ],
        40,
      ),
    ),
    [
      [1, "first_turn"],
      [2, "input_tokens_decreased"],
      [3, "input_too_short"],
    ],
  );

  // A gap of 3,601 s is excluded, and one of 3,600 s from there is accepted
  const over = evaluate(
    [
      [9, 359, high, 1000, 9000],
      [12, 3960, high, 1000, 9000],
    ],
    3960,
    cursorAt(9, 359, high),
  );
  assert.deepEqual(reasonsOf(over), [[12, "gap_out_of_range"]]);
  assert.deepEqual(over.observations, []);
  assert.equal(over.nextCursor?.last_step_index, 12);
  const exact = evaluate(
    [
      [12, 3960, high, 1000, 9000],
      [13, 7560, high, 2500, 7500],
    ],
    7560,
    over.nextCursor,
  );
  assert.deepEqual(exact.observations, [
    {
      model: "gemini-4-neon",
      gap_seconds: 3600,
      age_seconds: 0,
      cache_hit: true,
      context_tokens_band: "0_32k",
    },
  ]);

  // Local settings that changed since the cursor exclude every unsent pair
  const hashChanged = evaluate(
    [
      [13, 7560, high, 2500, 7500],
      [14, 7740, high, 2000, 8000],
      [15, 7745, high, 2000, 8000],
    ],
    7750,
    cursorAt(13, 7560, high),
    "hash-b",
  );
  assert.deepEqual(hashChanged.observations, []);
  assert.deepEqual(reasonsOf(hashChanged), [
    [14, "settings_hash_changed"],
    [15, "settings_hash_changed"],
  ]);

  // Observations over 3,600 s old or over 300 s ahead are excluded, and the cursor still passes them
  assert.equal(MAX_GAP_SECONDS, 3600);
  assert.equal(MAX_FUTURE_SKEW_SECONDS, 300);
  const now = 20_000;
  const fresh = evaluate(
    [
      [1, now - 3700, medium, 10000, 0],
      [2, now - 3601, medium, 2000, 8000],
      [3, now - 3600, medium, 2000, 8000],
      [4, now, medium, 2000, 8000],
      [5, now + 300, medium, 2000, 8000],
      [6, now + 301, medium, 2000, 8000],
    ],
    now,
  );
  assert.deepEqual(reasonsOf(fresh), [
    [1, "first_turn"],
    [2, "stale_observation"],
    [3, null],
    [4, null],
    [5, null],
    [6, "future_observation"],
  ]);
  assert.deepEqual(
    fresh.observations.map((o) => o.age_seconds),
    [3600, 0, 0],
  );
  assert.equal(fresh.nextCursor?.last_step_index, 6);
  assert.equal(fresh.nextCursor?.last_epoch, base + now + 301);
  assert.equal(fresh.nextCursor?.updated_epoch, base + now);

  // The client and the server share the rules for models and short inputs
  assert.equal(
    CLIENT_MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
    MIN_PREVIOUS_TOTAL_INPUT_TOKENS,
  );
  assert.equal(CLIENT_EFFORT_SUFFIX_RE.source, EFFORT_SUFFIX_RE.source);
  assert.equal(CLIENT_BASE_MODEL_RE.source, BASE_MODEL_RE.source);
  for (const [name, model] of [
    ["gpt-5", "gpt-5"],
    ["  Claude-Opus-4.5-high ", "claude-opus-4.5"],
    ["model-a-high-medium", "model-a-high"],
    ["ab", "ab"],
    ["a".repeat(64), "a".repeat(64)],
  ] as const) {
    assert.equal(clientNormalizeBaseModel(name), model);
    assert.equal(normalizeBaseModel(name), model);
  }
  for (const name of invalidModels) {
    assert.equal(clientNormalizeBaseModel(name), null);
    assert.throws(() => normalizeBaseModel(name), ValidationError);
  }

  // Query options of the CLI
  assert.deepEqual(
    validateWeatherQueryParams({
      resolution: "5",
      window: "30",
      model: "GPT-5-high",
      region: "APAC",
      gap: "420",
    }),
    {
      resolution_minutes: 5,
      window_minutes: 30,
      model: "gpt-5",
      region: "APAC",
      gap_seconds: 420,
    },
  );
  for (const invalid of [
    { model: "bad/model" },
    { region: "XX" },
    { region: "SELF" },
    { region: "auto" },
    { resolution: "11" },
    { window: "4" },
  ]) {
    assert.throws(() => validateWeatherQueryParams(invalid));
  }
});

test("keeps the settings hash across cache-neutral settings and changes it for everything else", () => {
  const memory = memoryFiles();
  const home = memory.root;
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
    memory.restore();
  }
});

test("normalizes and validates observations including effort stripping, gap_seconds=3600, and fail-fast rejections", () => {
  // The minimal form has no band. Tokens are judged against the previous total input, which also
  // leads to the band: exactly 50% is a miss
  const minimal = { model: "gpt-5", gap_seconds: 60 };
  for (const [fields, expected] of [
    [
      {
        model: "GEMINI-4-NEON-xhigh",
        gap_seconds: 3600,
        cache_hit: true,
        context_tokens_band: "256k_plus",
      },
      {
        model: "gemini-4-neon",
        gap_seconds: 3600,
        gap_minute: 59,
        context_tokens_band: "256k_plus",
      },
    ],
    [
      { gap_seconds: 0, cache_hit: false, context_tokens_band: "0_32k" },
      {
        gap_seconds: 0,
        gap_minute: 0,
        cache_hit: false,
        context_tokens_band: "0_32k",
      },
    ],
    [{ cache_hit: true }, {}],
    [{ cache_hit: false }, { cache_hit: false }],
    ...(
      [
        [10_000, 5000, false, "0_32k"],
        [10_000, 5001, true, "0_32k"],
        [11_577, 11_578, true, "0_32k"],
        [32_000, 16_000, false, "32k_128k"],
        [256_000, 128_001, true, "256k_plus"],
      ] as const
    ).map(([previous, read, cache_hit, context_tokens_band]) => [
      {
        previous_total_input_tokens: previous,
        total_input_tokens: 300_000,
        cache_read_tokens: read,
      },
      { cache_hit, context_tokens_band },
    ]),
    // Token counts may come with the values that they lead to
    [
      {
        ...rawTokens,
        cache_read_tokens: 7500,
        cache_hit: true,
        context_tokens_band: "0_32k",
      },
      { context_tokens_band: "0_32k" },
    ],
  ] as Array<[Record<string, unknown>, Partial<NormalizedObservation>]>) {
    assert.deepEqual(
      validateObservationInput({ ...minimal, ...fields }, "EUR"),
      {
        model: "gpt-5",
        region: "EUR",
        context_tokens_band: null,
        gap_seconds: 60,
        gap_minute: 1,
        age_seconds: 0,
        cache_hit: true,
        ...expected,
      },
    );
  }

  const tokens = { ...rawTokens, cache_read_tokens: 5000 };
  const minimum = "must be an integer greater than or equal to 4101";
  for (const [fields, message] of [
    [
      { ...tokens, previous_total_input_tokens: 4100 },
      `previous_total_input_tokens: ${minimum}`,
    ],
    [
      { ...tokens, previous_total_input_tokens: 5000.5 },
      `previous_total_input_tokens: ${minimum}`,
    ],
    [
      { ...tokens, total_input_tokens: 0 },
      "total_input_tokens: must be a positive integer",
    ],
    [
      { ...tokens, total_input_tokens: -1 },
      "total_input_tokens: must be a positive integer",
    ],
    [
      { ...tokens, cache_read_tokens: -1 },
      "cache_read_tokens: must be a non-negative integer",
    ],
    [
      { ...tokens, other: 500 },
      "unknown: fields that are not part of an observation are not allowed",
    ],
    [
      { ...tokens, cache_hit: true },
      "cache_hit: must be consistent with the token counts",
    ],
    [
      { ...tokens, context_tokens_band: "32k_128k" },
      "context_tokens_band: must be consistent with the token counts",
    ],
    [
      {},
      "cache_hit: is required unless previous_total_input_tokens, total_input_tokens, and cache_read_tokens are provided",
    ],
  ] as Array<[Record<string, unknown>, string]>) {
    assert.throws(
      () => validateObservationInput({ ...minimal, ...fields }, "APAC"),
      (err) =>
        err instanceof ValidationError &&
        err.status === 400 &&
        err.message.endsWith(` ${message}`),
      message,
    );
  }

  // One observation or a batch of 1 to 64
  assert.equal(MAX_BATCH_OBSERVATIONS, 64);
  for (const body of [
    { observation, extra: 1 },
    {},
    { observation, observations: [observation] },
    { observations: [] },
    { observations: Array(65).fill(observation) },
  ]) {
    assert.throws(
      () => validateObservationRequestBody(body, "EUR"),
      ValidationError,
    );
  }

  // The query has one set of names: GET and POST reject the same input with the same message
  const allowedNames =
    "resolution_minutes, window_minutes, model, region, gap_seconds";
  for (const [input, message] of [
    ...["other", ""].map((name) => [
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
    assert.throws(() => validateWeatherQueryFromJson(input, "APAC"), expected);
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
});

test("runs end-to-end from transcript pairs through normalization, 60-minute ring wrap, and 1m/2m/5m/10m heatmap aggregation", () => {
  // Stage 1: observations of the client. 3 at gap=60s (1 hit), 3 at gap=60s (2 hits), and 1 hit at gap=3600s
  const base = 1_760_100_000;
  const extract = (reads: number[], lastGap = 60) => {
    const responses = [0, ...reads].map((read, i) => {
      const seconds = i === reads.length ? (i - 1) * 60 + lastGap : i * 60;
      const model = "gemini-4-neon-medium";
      return makeResponse(i + 1, base + seconds, model, 10_000 - read, read);
    });
    const { observations } = evaluateTranscriptPairs(scanOf(responses), {
      cursor: null,
      currentSettingsHash: "stable-hash",
      nowEpoch: responses.at(-1)?.epoch ?? assert.fail(),
    });
    // They are counted at the minute that the test records them
    return observations.map((o) =>
      validateObservationInput({ ...o, age_seconds: 0 }, "APAC"),
    );
  };
  const earlier = extract([8000, 5000, 1000]);
  const recent = [...extract([5001, 9000, 0]), ...extract([9000], 3600)];
  assert.deepEqual([earlier.length, recent.length], [3, 4]);

  // Stage 2 + Stage 3: Normalize and ingest into 60-minute ring buffer
  const slots = createEmptyRingSlots();
  const currentMinute = 30_000_000;
  const nowMs = currentMinute * 60_000;
  const recordAt = (
    minutesAgo: number,
    observations: NormalizedObservation[],
  ) =>
    recordRingObservations(
      slots,
      observations,
      (currentMinute - minutesAgo) * 60,
    );
  const one = (
    model: string,
    region: CoarseRegion,
    gap_seconds = 120,
    cache_hit = true,
  ) => validateObservationInput({ model, gap_seconds, cache_hit }, region);
  // Not in the snapshot: 61 minutes ago is outside the window, and the slot of 60 minutes ago is used
  // again by the current minute
  recordAt(61, [one("gemini-helium", "NAM", 120, false)]);
  recordAt(RING_SLOT_COUNT, [one("gemini-4-carbon", "EUR")]);
  recordAt(40, earlier);
  recordAt(5, recent);
  recordAt(0, [one("gemini-4-neon-high", "APAC")]);
  assert.equal(
    slots[currentMinute % RING_SLOT_COUNT]?.minuteEpoch,
    currentMinute,
  );

  // POST and GET share the schema and the output, and without minSeriesSamples one sample is enough
  const snapshotOf = (
    query: Record<string, string | number>,
    source: Array<RingSlot | null> = slots,
    options?: { minSeriesSamples: number },
  ) => {
    const fromPost = validateWeatherQueryFromJson(query, "APAC");
    const params = new URLSearchParams(
      Object.entries(query).map(([name, value]) => [name, String(value)]),
    );
    assert.deepEqual(
      fromPost,
      validateWeatherQueryFromSearchParams(params, "APAC"),
    );
    return buildWeatherSnapshot(source, fromPost, "APAC", nowMs, options);
  };
  const snapshot = snapshotOf({});
  assert.deepEqual(snapshotOf({}, slots, { minSeriesSamples: 1 }), snapshot);
  const filtered = snapshotOf({
    resolution_minutes: 5,
    window_minutes: 30,
    model: "gemini-4-neon-medium",
    region: "APAC",
  });
  assert.equal(filtered.total_samples, 5);
  assert.deepEqual(Object.keys(filtered), Object.keys(snapshot));

  // The threshold applies to the total of a model over its regions
  const few = createEmptyRingSlots();
  recordRingObservations(
    few,
    [
      one("model-b", "APAC", 60),
      one("model-a", "NAM", 60, false),
      one("model-a", "APAC", 60),
    ],
    currentMinute * 60,
  );
  const a = [
    ["model-a", "APAC", 1],
    ["model-a", "NAM", 1],
  ];
  for (const [minSeriesSamples, series, models, regions] of [
    [1, [...a, ["model-b", "APAC", 1]], ["model-a", "model-b"], 2],
    [2, a, ["model-a"], 2],
    [3, [], [], 0],
  ] as Array<[number, unknown[][], string[], number]>) {
    const snap = snapshotOf({}, few, { minSeriesSamples });
    assert.deepEqual(
      snap.series.map((s) => [s.model, s.region, s.total_samples]),
      series,
    );
    assert.equal(snap.total_samples, series.length);
    assert.deepEqual(snap.available_models, models);
    assert.equal(snap.available_regions.length, regions);
  }
  assert.equal(
    snapshotOf({ gap_seconds: 60 }, few, { minSeriesSamples: 2 }).gap_hit_rate,
    0.5,
  );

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

  // A snapshot reads each slot once
  let slotReads = 0;
  const counted = new Proxy(slots, {
    get(target, prop, receiver) {
      slotReads += typeof prop === "string" && /^\d+$/.test(prop) ? 1 : 0;
      return Reflect.get(target, prop, receiver);
    },
  });
  // [0, 300): 4/7 hits
  const gap = snapshotOf({ resolution_minutes: 5, gap_seconds: 60 }, counted);
  assert.ok(slotReads <= RING_SLOT_COUNT, `${slotReads} slot reads`);
  assert.equal(gap.total_samples, 7);
  assert.equal(gap.gap_hit_rate, 0.5714);

  assert.deepEqual(snapshot.available_models, ["gemini-4-neon"]);
  assert.deepEqual(snapshot.available_regions, ["APAC"]);
  assert.equal(snapshot.total_samples, 8);
  // Without gap_seconds there is no single rate, however many samples exist
  assert.equal(snapshot.gap_hit_rate, null);
  // One series per model and region: 1/3 at T-40 and 2/3 at T-5 share the bucket of 60 s
  assert.equal(snapshot.series.length, 1);
  const buckets = [
    [1, 3, 6],
    [2, 1, 1],
    [59, 1, 1],
  ] as const;
  assert.deepEqual(snapshot.series[0], {
    model: "gemini-4-neon",
    region: "APAC",
    total_samples: 8,
    buckets: buckets.map(([minute, hits, total]) => ({
      gap_min_seconds: minute * 60,
      gap_max_seconds: (minute + 1) * 60,
      hits,
      total,
      hit_rate: hits / total,
    })),
  });

  // The turns of the client have a band and the single ones do not; `region` does not narrow the bands
  assert.deepEqual(snapshot.context_series, [
    {
      model: "gemini-4-neon",
      context_tokens_band: "0_32k",
      total_samples: 7,
      buckets: snapshot.series[0]?.buckets.filter(
        (b) => b.gap_min_seconds !== 120,
      ),
    },
  ]);
  const elsewhere = snapshotOf({ region: "NAM" });
  assert.deepEqual(elsewhere.series, []);
  assert.deepEqual(elsewhere.context_series, snapshot.context_series);

  // Stage 4: the heatmaps have the 4 regions and the 4 bands in fixed order, and merge the buckets into their cells
  for (const [resolution, slotCount, cells] of [
    [1, 60, buckets],
    [
      2,
      30,
      [
        [0, 3, 6],
        [1, 1, 1],
        [29, 1, 1],
      ],
    ],
    [
      5,
      12,
      [
        [0, 4, 7],
        [11, 1, 1],
      ],
    ],
    [
      10,
      6,
      [
        [0, 4, 7],
        [5, 1, 1],
      ],
    ],
  ] as Array<[1 | 2 | 5 | 10, number, number[][]]>) {
    const heatmap = aggregateModelHeatmaps(snapshot, resolution);
    assert.equal(heatmap.resolutionMinutes, resolution);
    assert.equal(heatmap.slotCount, slotCount);
    assert.equal(heatmap.models.length, 1);
    const [row] = heatmap.models;
    assert.ok(row);
    assert.equal(row.model, "gemini-4-neon");
    assert.deepEqual(
      [...row.rows.region, ...row.rows.context].map((r) => [
        r.label,
        r.totalSamples,
        r.cells.length,
      ]),
      [
        ["APAC", 8, slotCount],
        ["NAM", 0, slotCount],
        ["EUR", 0, slotCount],
        ["OTHER", 0, slotCount],
        ["< 32k", 7, slotCount],
        ["32k–128k", 0, slotCount],
        ["128k–256k", 0, slotCount],
        ["256k+", 0, slotCount],
      ],
    );
    // The turn without a band, a hit after 2 minutes, is only in the region
    const bandCells = cells.flatMap(([i = 0, hits = 0, total = 0]) => {
      const without = i === Math.floor(2 / resolution) ? 1 : 0;
      return total > without ? [[i, hits - without, total - without]] : [];
    });
    for (const [rows, expected] of [
      [row.rows.region, cells],
      [row.rows.context, bandCells],
    ] as const) {
      const [observed, ...empty] = rows;
      assert.deepEqual(
        observed?.cells.flatMap((c, i) =>
          c.total > 0 ? [[i, c.hits, c.total, c.hitRate, c.gapStartMin]] : [],
        ),
        expected.map(([i = 0, hits = 0, total = 0]) => [
          i,
          hits,
          total,
          hits / total,
          i * resolution,
        ]),
      );
      for (const cell of empty.flatMap((r) => r.cells)) {
        assert.deepEqual([cell.total, cell.hitRate], [0, null]);
      }
    }
  }
});

test("narrows aggregation to the single elapsed-time bucket containing gap_seconds", () => {
  const slots = createEmptyRingSlots();
  const currentMinute = 30_000_000;
  const nowMs = currentMinute * 60_000;
  const record = (
    model: string,
    gap_seconds: number,
    cache_hit: boolean,
    minutesAgo: number,
  ) =>
    recordRingObservations(
      slots,
      [
        validateObservationInput(
          { model, gap_seconds, cache_hit, age_seconds: minutesAgo * 60 },
          "APAC",
        ),
      ],
      currentMinute * 60,
    );
  // [0, 300): 1/2
  record("gpt-5", 0, false, 40);
  record("gpt-5", 299, true, 5);
  // [300, 600): 2/4
  record("gpt-5", 300, true, 40);
  record("gpt-5", 420, true, 5);
  record("gpt-5", 420, false, 5);
  record("gpt-5", 599, false, 5);
  // last bucket: 1/1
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

  const cases: Array<[number, number, [number, number], number, number]> = [
    // gap, resolution, bucket, total, hit rate
    [0, 5, [0, 300], 2, 0.5],
    [299, 5, [0, 300], 2, 0.5],
    [300, 5, [300, 600], 4, 0.5],
    [420, 5, [300, 600], 4, 0.5],
    [3600, 5, [3300, 3600], 1, 1],
    [420, 1, [420, 480], 2, 0.5],
    [3600, 1, [3540, 3600], 1, 1],
    // 60 is not divisible by 7: the last bucket is the 4-minute remainder
    [3600, 7, [3360, 3600], 1, 1],
  ];
  for (const [gap, resolution, bucket, total, hitRate] of cases) {
    const snap = snapshotFor(gap, resolution, "gpt-5");
    assert.equal(snap.filters.gap_seconds, gap);
    assert.deepEqual(snap.filters.gap_bucket_seconds, bucket);
    assert.equal(snap.total_samples, total);
    assert.equal(snap.gap_hit_rate, hitRate);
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
    series: [],
  });

  // The Web parser accepts both forms and requires every field
  const contextSeries = {
    model: "gpt-5",
    context_tokens_band: "256k_plus" as const,
    total_samples: 2,
    buckets: all.series[0]?.buckets ?? assert.fail(),
  };
  const banded = { ...all, context_series: [contextSeries] };
  for (const snap of [all, empty, banded]) {
    assert.deepEqual(parseWeatherSnapshot(snap), snap);
  }
  for (const context_series of [
    undefined,
    [{ ...contextSeries, context_tokens_band: "64k" }],
    [{ ...contextSeries, total_samples: -1 }],
    [{ ...contextSeries, buckets: undefined }],
  ]) {
    assert.throws(() => parseWeatherSnapshot({ ...all, context_series }));
  }
  const { gap_bucket_seconds: _omitted, ...withoutBucket } = empty.filters;
  assert.throws(() =>
    parseWeatherSnapshot({ ...empty, filters: withoutBucket }),
  );
  for (const field of ["evicted_samples", "evicted_context_samples"]) {
    assert.throws(() => parseWeatherSnapshot({ ...empty, [field]: undefined }));
  }
  for (const caller_region of [undefined, null, "self"]) {
    assert.throws(() => parseWeatherSnapshot({ ...empty, caller_region }));
  }
});

test("expires a kept snapshot after 60 minutes and refreshes on reconnection only when allowed", () => {
  const nowMs = Date.parse("2026-12-25T04:00:00.000Z");
  const staleCases: Array<[string, boolean]> = [
    [new Date(nowMs - 3_600_000).toISOString(), false],
    [new Date(nowMs - 3_600_001).toISOString(), true],
    [new Date(nowMs + 5_000).toISOString(), false],
    ["not-a-date", true],
    ["", true],
  ];
  for (const [generatedAt, stale] of staleCases) {
    assert.equal(isSnapshotStale(generatedAt, nowMs), stale, generatedAt);
  }

  const allowed = {
    resolutionInvalid: false,
    visibilityState: "visible",
    userFetchActive: false,
    nowMs,
    retryAfterUntilMs: 0,
  } as const;
  const refreshCases: Array<
    [Partial<Parameters<typeof canRefreshImmediately>[0]>, boolean]
  > = [
    [{}, true],
    [{ visibilityState: "hidden" }, false],
    [{ resolutionInvalid: true }, false],
    [{ userFetchActive: true }, false],
    [{ retryAfterUntilMs: nowMs + 1 }, false],
    [{ retryAfterUntilMs: nowMs }, true],
    [{ retryAfterUntilMs: nowMs - 1 }, true],
  ];
  for (const [override, expected] of refreshCases) {
    assert.equal(
      canRefreshImmediately({ ...allowed, ...override }),
      expected,
      JSON.stringify(override),
    );
  }
});

interface CachedEntry {
  body: string;
  status: number;
  headers: Array<[string, string]>;
  expiresAtMs: number;
}

interface SavedState {
  slots: RingSlot[];
  circuit: { daily_count: number; monthly_count: number };
}

interface ApiRequest {
  method?: string;
  body?: unknown;
  ip?: string;
  continent?: string;
  headers?: Record<string, string>;
}

const SENTINEL_URL = "https://embercline.internal/__circuit_breaker_sentinel";

/** The Worker, its edge cache, and the storage of its Durable Object, which every server test shares. */
const server = (() => {
  const clock = { ms: 1_760_200_020_000 }; // aligned to minute boundary + 20s
  const now = () => clock.ms;
  const edge = new Map<string, CachedEntry>();
  const faults = { sql: false, write: false };
  const db = new DatabaseSync(":memory:");
  const all = (query: string, ...bindings: SQLInputValue[]) =>
    db.prepare(query).all(...bindings);
  const totalChanges = () => Number(all("SELECT total_changes() AS n")[0]?.n);
  let changesBefore = 0;
  const state = {
    id: { toString: () => "global-test-do" },
    storage: {
      sql: {
        exec(query: string, ...bindings: SQLInputValue[]) {
          if (faults.sql || (faults.write && !query.startsWith("SELECT"))) {
            throw new Error("simulated sqlite failure");
          }
          const rows = all(query, ...bindings);
          return { toArray: () => rows };
        },
      },
      transactionSync<T>(callback: () => T): T {
        db.exec("BEGIN");
        try {
          const result = callback();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    },
  } as unknown as DurableObjectState;
  const saved = () =>
    JSON.parse(
      String(all("SELECT payload FROM weather_state")[0]?.payload),
    ) as SavedState;
  const urlOf = (request: RequestInfo | URL) =>
    request instanceof Request ? request.url : String(request);
  const cache = {
    async match(request: RequestInfo | URL) {
      const entry = edge.get(urlOf(request));
      return entry && clock.ms < entry.expiresAtMs
        ? new Response(entry.body, entry)
        : undefined;
    },
    async put(request: RequestInfo | URL, response: Response) {
      const maxAge = /max-age=(\d+)/.exec(
        response.headers.get("Cache-Control") ?? "",
      );
      edge.set(urlOf(request), {
        body: await response.text(),
        status: response.status,
        headers: [...response.headers],
        expiresAtMs: clock.ms + Number(maxAge?.[1] ?? 60) * 1000,
      });
    },
    delete: async (request: RequestInfo | URL) => edge.delete(urlOf(request)),
  } as unknown as Cache;

  /** A new Durable Object on what is saved */
  const newDo = (options?: WeatherDOOptions, env?: Env) =>
    new EmberclineWeatherDO(state, env, { now, ...options });

  /** Sends observations to the Durable Object as the Worker would. */
  const observe = (
    target: EmberclineWeatherDO,
    items: Array<Record<string, unknown>> = [{}],
    query: Record<string, unknown> | null = null,
  ) =>
    target.fetch(
      new Request("https://do.internal/observe", {
        method: "POST",
        body: JSON.stringify({
          observations: items.map((item) =>
            validateObservationInput({ ...observation, ...item }, "APAC"),
          ),
          query,
          source: "198.51.100.1",
        }),
      }),
    );

  const readSlots = async (target: EmberclineWeatherDO) => {
    const res = await target.fetch(
      new Request("https://do.internal/internal/ring"),
    );
    assert.equal(res.status, 200);
    return ((await res.json()) as { slots: RingSlot[] }).slots;
  };

  /** Connects a Worker with its own rate limits to `target`. */
  const connect = (target: EmberclineWeatherDO, { cached = true } = {}) => {
    const limiter = new ClientRateLimiter();
    const worker = createWorkerHandler({
      now,
      getCache: () => (cached ? cache : undefined),
      rateLimiter: limiter,
    });
    const calls = { count: 0 };
    const stub = {
      fetch(input: RequestInfo | URL, init?: RequestInit) {
        calls.count += 1;
        return target.fetch(new Request(input, init));
      },
    };
    const env = {
      WEATHER_DO: { idFromName: (name: string) => name, get: () => stub },
    } as unknown as Env;

    /** Sends one request, checks the headers that every response has, and reads its body. */
    const send = async (
      path: string,
      { method = "GET", body, ip, continent = "AS", headers }: ApiRequest = {},
      requestEnv = env,
    ) => {
      const request = new Request(`https://embercline.test/api/v1/${path}`, {
        method,
        headers: {
          ...(body !== undefined &&
            !(body instanceof Uint8Array) && {
              "Content-Type": "application/json",
            }),
          ...(ip !== undefined && { "CF-Connecting-IP": ip }),
          ...headers,
        },
        ...(body !== undefined && {
          body:
            typeof body === "string" || body instanceof Uint8Array
              ? (body as BodyInit)
              : JSON.stringify(body),
        }),
      });
      Object.defineProperty(request, "cf", { value: { continent } });
      const res = await worker.fetch(request, requestEnv);
      const header = (name: string) => res.headers.get(name);
      const isPost = method === "POST" && path === "observations";
      const exposed = [
        ...(res.headers.has("Retry-After") ? ["Retry-After"] : []),
        CLIENT_VERSION_HEADER,
      ].join(", ");
      assert.deepEqual(
        [
          header("Content-Security-Policy"),
          header("X-Content-Type-Options"),
          header("X-Frame-Options"),
          header("Referrer-Policy"),
          header(CLIENT_VERSION_HEADER),
          // Only reads are open to other origins
          header("Access-Control-Allow-Origin"),
          header("Access-Control-Expose-Headers"),
        ],
        [
          "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          "nosniff",
          "DENY",
          "no-referrer",
          packageJson.version,
          isPost ? null : "*",
          isPost || method === "OPTIONS" ? null : exposed,
        ],
      );
      if (isPost || res.status >= 400) {
        assert.equal(header("Cache-Control"), "no-store");
      }
      const text = await res.text();
      return {
        status: res.status,
        header,
        text,
        json: <T = { error: string }>() => JSON.parse(text) as T,
      };
    };
    return {
      calls,
      limiter,
      send,
      post: (body: unknown, options?: ApiRequest) =>
        send("observations", { method: "POST", body, ...options }),
      get: (search = "", options?: ApiRequest) =>
        send(`weather?${search}`, options),
    };
  };

  return {
    clock,
    edge,
    cache,
    faults,
    all,
    saved,
    save: (payload: unknown) =>
      all(
        "UPDATE weather_state SET payload = ?",
        typeof payload === "string" ? payload : JSON.stringify(payload),
      ),
    rowsWritten: () => totalChanges() - changesBefore,
    newDo,
    observe,
    readSlots,
    connect,
    /** Empties the storage and the edge cache. */
    reset() {
      resetEdgeCircuitBreakerMemory();
      edge.clear();
      db.exec("DROP TABLE IF EXISTS weather_state");
      changesBefore = totalChanges();
    },
  };
})();

/** Leaves the client that sent the only request so far with one request before its limit. */
function leaveOneRequest(limiter: ClientRateLimiter, limit: number) {
  const { entries } = limiter as unknown as {
    entries: Map<string, { count: number }>;
  };
  const bucket = [...entries.values()].at(-1);
  assert.equal(bucket?.count, 1);
  bucket.count = limit - 1;
}

test("evicts the least used models and items, and keeps evicted samples in their minute", () => {
  const m = 30_100_000;
  const obs = (model: string, gapMinute = 1, minutesAgo = 0) =>
    validateObservationInput(
      {
        model,
        gap_seconds: gapMinute * 60,
        cache_hit: true,
        age_seconds: minutesAgo * 60,
      },
      "APAC",
    );
  const snapshotOf = (
    slots: Array<RingSlot | null>,
    query: Record<string, unknown> = {},
    minutesLater = 0,
  ) =>
    buildWeatherSnapshot(
      slots,
      validateWeatherQueryFromJson(query, "APAC"),
      "APAC",
      (m + minutesLater) * 60_000,
    );

  // model-b and model-c tie on 3 samples -> model-d evicts model-c, last seen earlier
  const slots = createEmptyRingSlots();
  for (const items of [
    [
      ...Array(4).fill(obs("model-a")),
      ...Array(3).fill(obs("model-b", 1, 2)),
      ...Array(3).fill(obs("model-c", 1, 5)),
    ],
    [obs("model-d")],
  ]) {
    recordRingObservations(slots, items, m * 60, { maxActiveModels: 3 });
  }
  assert.deepEqual(snapshotOf(slots).available_models, [
    "model-a",
    "model-b",
    "model-d",
  ]);

  // Tie-break by lexicographical order when both total and last minute match
  const tieSlots = createEmptyRingSlots();
  recordRingObservations(
    tieSlots,
    ["model-z", "model-a", "model-m"].map((name) => obs(name)),
    m * 60,
    { maxActiveModels: 2 },
  );
  assert.deepEqual(snapshotOf(tieSlots).available_models, [
    "model-m",
    "model-z",
  ]);

  // Items: fewest samples, then oldest minute, then key; samples added within the request count
  const keySlots = createEmptyRingSlots();
  for (const [items, expected] of [
    [
      [[1, 1], [1, 1], [1], [1], [2]],
      ["0:1x2", "0:2x1", "1:1x2"],
    ],
    [
      [[3], [3]],
      ["0:1x2", "0:3x2", "1:1x2"],
    ],
    [
      [[4], [4], [5]],
      ["0:3x2", "0:4x2", "0:5x1"],
    ],
  ] as Array<[Array<[number, number?]>, string[]]>) {
    recordRingObservations(
      keySlots,
      items.map((item) => obs("model-a", ...item)),
      m * 60,
      { maxActiveKeys: 3 },
    );
    assert.deepEqual(
      keySlots
        .flatMap((slot) =>
          Object.entries(slot?.counts ?? {}).map(
            ([key, pair]) =>
              `${m - (slot as RingSlot).minuteEpoch}:${key.split("|")[2]}x${pair[1]}`,
          ),
        )
        .sort(),
      expected,
    );
  }
  assert.equal(snapshotOf(keySlots).evicted_samples, 5);

  // Items of both kinds share the limit and the order; a model leaves with its items of both kinds
  const mixed = createEmptyRingSlots();
  const banded = (model: string) => ({
    ...obs(model),
    context_tokens_band: "0_32k" as const,
  });
  for (const [items, limits, evicted, keys] of [
    [
      [banded("model-a"), banded("model-a"), obs("model-b")],
      { maxActiveKeys: 2 },
      [0, 2],
      [["model-a|APAC|1", "model-b|APAC|1"], []],
    ],
    [
      [banded("model-b")],
      {},
      [0, 2],
      [["model-a|APAC|1", "model-b|APAC|1"], ["model-b|0_32k|1"]],
    ],
    [
      [obs("model-a"), obs("model-c")],
      { maxActiveModels: 2 },
      [2, 3],
      [["model-a|APAC|1", "model-c|APAC|1"], []],
    ],
  ] as Array<[NormalizedObservation[], object, number[], string[][]]>) {
    recordRingObservations(mixed, items, m * 60, limits);
    const slot = mixed[m % RING_SLOT_COUNT] ?? assert.fail();
    assert.deepEqual(
      [slot.counts, slot.contextCounts].map((c) => Object.keys(c).sort()),
      keys,
    );
    const { evicted_samples, evicted_context_samples } = snapshotOf(mixed);
    assert.deepEqual([evicted_samples, evicted_context_samples], evicted);
  }

  // 65th model, 4,097th item: accepted = total + evicted, whatever the filters
  const fullRing = (countsByMinutesAgo: string[][]) => {
    const full = createEmptyRingSlots();
    for (const [ago, keys] of countsByMinutesAgo.entries()) {
      // Without a prototype, V8 adds 1,024 keys much faster
      const counts: RingSlot["counts"] = Object.create(null);
      for (const key of keys) {
        counts[key] = [1, 1];
      }
      full[(m - ago) % RING_SLOT_COUNT] = {
        minuteEpoch: m - ago,
        counts,
        contextCounts: {},
        evictedSamples: 0,
        evictedContextSamples: 0,
      };
    }
    return full;
  };
  const fullModels = fullRing(
    Array.from({ length: 32 }, (_, i) => [`m-${i}|APAC|1`, `n-${i}|APAC|1`]),
  );
  recordRingObservations(fullModels, [obs("new-model")], m * 60);
  const snap = snapshotOf(fullModels);
  assert.equal(snap.evicted_samples, 1);
  assert.equal(snap.total_samples + snap.evicted_samples, 65);
  const filtered = snapshotOf(fullModels, { model: "none", gap_seconds: 3600 });
  assert.equal(filtered.total_samples, 0);
  assert.equal(filtered.evicted_samples, 1);
  const evictedMinute =
    fullModels.find((slot) => slot?.evictedSamples === 1)?.minuteEpoch ??
    assert.fail("no evicted samples");
  const leavesAfter = evictedMinute + 60 - m;
  assert.equal(snapshotOf(fullModels, {}, leavesAfter - 1).evicted_samples, 1);
  assert.equal(snapshotOf(fullModels, {}, leavesAfter).evicted_samples, 0);

  assert.equal(MAX_ACTIVE_KEYS, 4096);
  const fullItems = fullRing(
    [0, 1, 2, 3].map((ago) =>
      Array.from(
        { length: MAX_ACTIVE_KEYS / 4 },
        (_, i) =>
          `m-${ago}${i >> 7}|${["APAC", "NAM", "EUR", "OTHER"][(i >> 5) & 3]}|${i & 31}`,
      ),
    ),
  );
  const itemCounts = () =>
    [0, 1, 2, 3].map(
      (ago) =>
        Object.keys(fullItems[(m - ago) % RING_SLOT_COUNT]?.counts ?? {})
          .length,
    );
  assert.deepEqual(itemCounts(), [1024, 1024, 1024, 1024]);
  recordRingObservations(
    fullItems,
    Array.from({ length: 8 }, (_, i) => obs(`m-0${i}`, 41)),
    m * 60,
  );
  assert.deepEqual(itemCounts(), [1032, 1024, 1024, 1016]);
  // The oldest of the 4 minutes holds every evicted item
  assert.deepEqual(
    [0, 1, 2, 3].map(
      (ago) => fullItems[(m - ago) % RING_SLOT_COUNT]?.evictedSamples,
    ),
    [0, 0, 0, 8],
  );
});

test("rejects invalid requests with security headers, read-only CORS, and no Durable Object call", async () => {
  server.reset();
  assert.equal(MAX_POST_BODY_BYTES, 16384);
  const { calls, send, post, get } = server.connect(server.newDo());
  for (const path of ["health", "observations", "weather"]) {
    const { status, header } = await send(path, { method: "OPTIONS" });
    assert.deepEqual(
      [
        status,
        header("Access-Control-Allow-Methods"),
        header("Access-Control-Allow-Headers"),
        header("Access-Control-Max-Age"),
      ],
      [204, "GET, HEAD, OPTIONS", "Content-Type, Accept", "86400"],
    );
  }
  assert.equal((await send("health")).status, 200);
  assert.equal((await send("nope")).status, 404);
  assert.equal((await send("weather", { method: "POST" })).status, 405);

  const single = { observation };
  const bytes = new TextEncoder().encode(JSON.stringify(single));
  const large = { ...single, padding: "x".repeat(MAX_POST_BODY_BYTES + 100) };
  for (const [status, error, body, headers] of [
    // Bytes are sent without a Content-Type
    [415, "unsupported_media_type", bytes, {}],
    [
      415,
      "unsupported_media_type",
      "{}",
      { "Content-Type": "text/plain; charset=utf-8" },
    ],
    [403, "forbidden", single, { Origin: "https://evil.example" }],
    [403, "forbidden", single, { "Sec-Fetch-Site": "cross-site" }],
    [
      413,
      "payload_too_large",
      "{}",
      { "Content-Length": String(MAX_POST_BODY_BYTES + 1) },
    ],
    [413, "payload_too_large", large, {}],
  ] as Array<[number, string, unknown, Record<string, string>]>) {
    const res = await post(body, { headers });
    assert.deepEqual([res.status, res.json().error], [status, error]);
  }

  // Every invalid field of every observation is listed; nothing submitted is echoed
  const marker = "leak-MARKER/7";
  const post400 = async (body: unknown, ip?: string) => {
    const { status, text, json } = await post(body, { ip });
    assert.equal(status, 400, text);
    assert.doesNotMatch(text, /MARKER|98765/);
    const parsed = json<InvalidObservationsBody>();
    assert.deepEqual(Object.keys(parsed), ["error", "message", "errors"]);
    assert.equal(parsed.error, "invalid_request");
    return parsed;
  };
  const modelReason = "must match /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/";
  const secondsReason = "must be an integer between 0 and 3600";
  const unknownReason =
    "fields that are not part of an observation are not allowed";
  const togetherReason =
    "is required: previous_total_input_tokens, total_input_tokens, and cache_read_tokens must be provided together";
  const tokensReason = "must be consistent with the token counts";
  const bandReason = "must be one of: 0_32k, 32k_128k, 128k_256k, 256k_plus";
  const tokens = {
    ...observation,
    previous_total_input_tokens: 9000,
    total_input_tokens: 10_000,
    cache_read_tokens: 8000,
  };
  // Each invalid observation with the errors of its fields
  const invalid: Array<[unknown, Array<[field: string, reason: string]>]> = [
    [observation, []],
    [
      { ...observation, model: marker, gap_seconds: 98765 },
      [
        ["model", modelReason],
        ["gap_seconds", secondsReason],
      ],
    ],
    [observation, []],
    [marker, [["observation", "must be a JSON object"]]],
    [
      {
        ...observation,
        [marker]: 1,
        [`${marker}2`]: 1,
        age_seconds: 98765,
        cache_hit: marker,
        context_tokens_band: marker,
      },
      [
        ["unknown", unknownReason],
        ["age_seconds", secondsReason],
        ["cache_hit", "must be a boolean"],
        ["context_tokens_band", bandReason],
      ],
    ],
    [
      { ...tokens, cache_read_tokens: 98765 },
      [["cache_read_tokens", "must not exceed total_input_tokens"]],
    ],
    [
      { model: "gpt-5", gap_seconds: 60, total_input_tokens: -98765 },
      [
        ["previous_total_input_tokens", togetherReason],
        ["total_input_tokens", "must be a positive integer"],
        ["cache_read_tokens", togetherReason],
      ],
    ],
    [
      { ...tokens, cache_read_tokens: 0, context_tokens_band: "32k_128k" },
      [
        ["cache_hit", tokensReason],
        ["context_tokens_band", tokensReason],
      ],
    ],
    [
      { ...observation, context_tokens_band: null },
      [["context_tokens_band", bandReason]],
    ],
    [
      { model: "gpt-5", gap_seconds: 60 },
      [
        [
          "cache_hit",
          "is required unless previous_total_input_tokens, total_input_tokens, and cache_read_tokens are provided",
        ],
      ],
    ],
    [
      { ...tokens, previous_total_input_tokens: 98765 },
      [
        [
          "total_input_tokens",
          "must not be less than previous_total_input_tokens",
        ],
        ["cache_hit", tokensReason],
      ],
    ],
    ...[
      "previous_total_input_tokens",
      "total_input_tokens",
      "cache_read_tokens",
    ].map((field): [unknown, Array<[string, string]>] => [
      { ...tokens, [field]: undefined },
      [[field, togetherReason]],
    ]),
    [
      { ...tokens, previous_total_input_tokens: 4100 },
      [
        [
          "previous_total_input_tokens",
          "must be an integer greater than or equal to 4101",
        ],
      ],
    ],
  ];
  const listed = await post400({ observations: invalid.map(([item]) => item) });
  assert.deepEqual(
    listed.errors,
    invalid.flatMap(([, errors], index) =>
      errors.map(([field, reason]) => ({ index, field, reason })),
    ),
  );
  assert.equal(
    listed.message,
    `Invalid observations: 13 of 15. First: index 1, model: ${modelReason}`,
  );
  assert.deepEqual(
    (await post400({ observation: { ...observation, [marker]: marker } }))
      .errors,
    [{ index: 0, field: "unknown", reason: unknownReason }],
  );

  // Anything outside the observations is checked first and leaves errors empty
  const invalidItem = { ...observation, gap_seconds: 98765 };
  for (const [body, message, ip] of [
    [`{"${marker}`, /valid JSON/],
    ["[]", /^Request body must be a JSON object$/],
    [{ observation: invalidItem, [marker]: 1 }, /unknown field/],
    [{ observation, observations: [invalidItem] }, /exactly one/],
    [{}, /exactly one/],
    [{ observations: marker }, /JSON array/],
    [{ observations: [] }, /between 1 and 64/],
    [{ observations: Array(65).fill(invalidItem) }, /between 1 and 64/],
    ...["true", 1, null, marker].map((dry_run) => [
      { observation: invalidItem, dry_run },
      /^dry_run /,
    ]),
    [
      { observation: invalidItem, query: { other: 5 } },
      /^unknown query field "other"; /,
    ],
    [{ observation: invalidItem, query: { model: marker } }, /^model /],
    ...[-1, 3601, 1.5, "420", null].map((gap_seconds) => [
      { observation, query: { gap_seconds } },
      /^gap_seconds /,
    ]),
    ...["SELF", "auto"].map((region) => [
      { observation, query: { region } },
      /^region /,
    ]),
    [{ observation: invalidItem }, /IPv6/, "2001:db8::bad::1"],
  ] as Array<[unknown, RegExp, string?]>) {
    const rejected = await post400(body, ip);
    assert.deepEqual(rejected.errors, []);
    assert.match(rejected.message, message);
  }
  for (const age_seconds of [-1, 3601, 1.5, null, "0"]) {
    const { errors } = await post400({
      observation: { ...observation, age_seconds },
    });
    assert.deepEqual(errors, [
      { index: 0, field: "age_seconds", reason: secondsReason },
    ]);
  }
  for (const search of [
    "other=5",
    ...["-1", "3601", "1.5", "abc", ""].map((gap) => `gap_seconds=${gap}`),
    "region=SELF",
    "region=auto",
  ]) {
    const res = await get(search);
    assert.deepEqual(
      [res.status, res.json().error],
      [400, "invalid_request"],
      search,
    );
  }
  assert.equal((await get("", { ip: "2001:db8::bad::1" })).status, 400);
  assert.equal(calls.count, 0);
});

test("accepts single, batch, and token observations, serves every query from one edge cache entry, and restores what is saved", async () => {
  server.reset();
  const { clock, edge } = server;
  const { calls, post, get } = server.connect(server.newDo());
  const postOk = async (body: unknown, headers?: Record<string, string>) => {
    const res = await post(body, { headers });
    assert.equal(res.status, 200, res.text);
    return res.json<ObservationResponse>();
  };

  // Without query, the response has no snapshot key
  const accepted = {
    accepted: true,
    recorded: true,
    accepted_count: 1,
    normalized_model: "gpt-5",
    normalized_models: ["gpt-5"],
    region: "APAC",
  };
  const { interpreted: _, ...minimal } = await postOk(
    { observation: { ...observation, model: "gpt-5-high" } },
    {
      "Content-Type": "application/json; charset=utf-8",
      "Sec-Fetch-Site": "none",
    },
  );
  assert.deepEqual(minimal, accepted);

  const claude = { ...observation, model: "claude-opus-4-medium" };
  const { cache_hit: _hit, ...claudeTokens } = { ...claude, ...rawTokens };
  const gptTokens = { ...claudeTokens, model: "gpt-5-high" };
  const { interpreted, ...batch } = await postOk({
    observations: [
      { ...gptTokens, cache_read_tokens: 8000 },
      { ...gptTokens, gap_seconds: 120, cache_read_tokens: 5000 },
      claude,
      { ...claudeTokens, cache_read_tokens: 5001 },
      { ...claude, cache_hit: false },
    ],
  });
  assert.deepEqual(batch, {
    ...accepted,
    accepted_count: 5,
    normalized_model: "claude-opus-4",
    normalized_models: ["gpt-5", "claude-opus-4"],
  });
  // Exactly 50% is a miss
  assert.deepEqual(
    interpreted.map((o) => [o.cache_hit, o.context_tokens_band]),
    [
      [true, "0_32k"],
      [false, "0_32k"],
      [true, null],
      [true, "0_32k"],
      [false, null],
    ],
  );
  assert.doesNotMatch(
    JSON.stringify([batch, interpreted, server.saved()]),
    /\b(?:10000|30000|8000|5000|5001)\b/,
  );

  // With query, the snapshot holds the single sample of a new model at once
  const models = ["claude-opus-4", "gpt-5", "one-off-model"];
  const { snapshot } = await postOk({
    observation: { ...observation, model: "one-off-model" },
    query: {},
  });
  assert.deepEqual(snapshot?.available_models, models);
  assert.equal(snapshot?.total_samples, 7);
  assert.deepEqual(
    snapshot?.context_series.map((s) => [
      s.model,
      s.context_tokens_band,
      s.total_samples,
    ]),
    [
      ["claude-opus-4", "0_32k", 1],
      ["gpt-5", "0_32k", 2],
    ],
  );
  assert.equal(calls.count, 3);

  // Every accepted POST wrote one row before its response: a new Durable Object holds all of it
  assert.equal(server.rowsWritten(), 3);
  const { circuit } = server.saved();
  assert.deepEqual([circuit.daily_count, circuit.monthly_count], [3, 3]);
  const restored = await server.readSlots(server.newDo());
  assert.deepEqual(
    (["counts", "contextCounts"] as const).map((name) =>
      restored
        .flatMap((slot) => Object.values(slot[name]))
        .reduce((sum, pair) => sum + pair[1], 0),
    ),
    [7, 3],
  );

  // The first GET fills the cache; other queries within 20 seconds are answered from it
  const getOk = async (search?: string) => {
    const res = await get(search);
    assert.equal(res.status, 200);
    assert.equal(res.header("Cache-Control"), "private, max-age=20");
    return res.json<WeatherSnapshot>();
  };
  const all = await getOk();
  assert.deepEqual(all.available_models, models);
  assert.equal(all.total_samples, 7);
  clock.ms += 5000;
  for (const [search, model] of [
    ["model=gpt-5-low&resolution_minutes=5", "gpt-5"],
    ["model=claude-opus-4&window_minutes=30", "claude-opus-4"],
  ] as const) {
    const snap = await getOk(search);
    assert.equal(snap.filters.model, model);
    assert.equal(snap.total_samples, 3);
    assert.equal(snap.series.length, 1);
  }
  assert.equal(calls.count, 4);
  assert.deepEqual([...edge.keys()], [RING_EDGE_CACHE_URL]);

  // Broken cache entries are removed: the ring is read again, and the breaker stays closed
  const broken = {
    body: "{broken",
    status: 200,
    headers: [],
    expiresAtMs: clock.ms + 20_000,
  };
  edge.set(RING_EDGE_CACHE_URL, broken);
  await getOk("model=gpt-5");
  assert.equal(calls.count, 5);
  edge.set(SENTINEL_URL, broken);
  assert.equal(await checkEdgeCircuitBreaker(clock.ms, server.cache), null);
  assert.equal(edge.has(SENTINEL_URL), false);
});

test("limits the requests of each client, counting an IPv6 /64 as one", async () => {
  server.reset();
  assert.equal(POST_OBSERVATIONS_LIMIT, 40);
  for (const [ip, normalized] of [
    ["2001:db8:0:1::1", "2001:0db8:0000:0001::/64"],
    ["2001:0DB8:0000:0001:abcd:ef01:2345:6789", "2001:0db8:0000:0001::/64"],
    ["2001:db8:0:2::1", "2001:0db8:0000:0002::/64"],
    ["::ffff:198.51.100.10", "198.51.100.10"],
    ["::ffff:c633:640a", "198.51.100.10"],
    ["::ffff:198.51.100.11", "198.51.100.11"],
  ] as const) {
    assert.equal(normalizeClientIp(ip), normalized);
  }
  for (const badIp of ["", "   ", "2001:db8::bad::1", "2001:db8:zzzz::1"]) {
    assert.throws(() => normalizeClientIp(badIp), InvalidClientIpError);
  }

  const { calls, limiter, post, get } = server.connect(server.newDo());
  // The addresses of a first request, the last accepted one, a rejected one, and another client
  for (const [first, last, rejected, other, dryRun] of [
    [
      "2001:db8:abcd:1::1",
      "2001:db8:abcd:1::ff",
      "2001:db8:abcd:1:ffff:ffff:ffff:ffff",
      "2001:db8:abcd:2::1",
      false,
    ],
    [
      "::ffff:198.51.100.77",
      "::ffff:198.51.100.77",
      "::ffff:c633:644d",
      "::ffff:198.51.100.78",
      false,
    ],
    ["198.51.100.11", "198.51.100.11", "198.51.100.11", "198.51.100.12", true],
  ] as const) {
    const before = calls.count;
    const statusFrom = async (ip: string) =>
      (await post({ observation, dry_run: dryRun }, { ip })).status;
    assert.equal(await statusFrom(first), 200);
    leaveOneRequest(limiter, POST_OBSERVATIONS_LIMIT);
    assert.equal(await statusFrom(last), 200);
    assert.equal(await statusFrom(rejected), 429);
    assert.equal(await statusFrom(other), 200);
    assert.equal(calls.count - before, dryRun ? 0 : 3);
  }

  const reader = { ip: "203.0.113.55" };
  assert.equal((await get("", reader)).status, 200);
  leaveOneRequest(limiter, GET_WEATHER_LIMIT);
  assert.equal((await get("", reader)).status, 200);
  const before = calls.count;
  const blocked = await get("", reader);
  assert.equal(blocked.status, 429);
  const retryAfter = Number(blocked.header("Retry-After"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
  const body = blocked.json<{ error: string; retry_after_seconds: number }>();
  assert.equal(body.error, "rate_limit_exceeded");
  assert.equal(body.retry_after_seconds, retryAfter);
  assert.equal(calls.count, before);

  assert.equal(MAX_RATE_LIMIT_ENTRIES, 4096);
  const bounded = new ClientRateLimiter({ maxEntries: 4 });
  for (let i = 0; i < 10; i += 1) {
    await bounded.check("post", `198.51.100.${i}`, 40, server.clock.ms);
  }
  assert.ok(bounded.size <= 4);
});

test("stops writes at the caps of the environment while GET continues, and keeps the trip over a restart", async () => {
  server.reset();
  const { clock, edge, faults, newDo, observe } = server;
  const day = 24 * 3600 * 1000;
  assert.equal(DAILY_WRITE_CAP, 90_000);
  assert.equal(MONTHLY_WRITE_CAP, 27_000_000);
  const caps = ["EMBERCLINE_DAILY_WRITE_CAP", "EMBERCLINE_MONTHLY_WRITE_CAP"];
  for (const name of caps) {
    for (const bad of ["", "0", "-1", "1.5", "1e3", "abc"]) {
      assert.throws(
        () => newDo({}, { [name]: bad }),
        new RegExp(`${name} must be a positive integer`),
      );
    }
  }

  const capped = newDo({}, { EMBERCLINE_DAILY_WRITE_CAP: "1" });
  const { calls, post, get } = server.connect(capped);
  assert.equal((await post({ observation })).status, 200);
  // The 2nd row trips the breaker, and the edge answers the 3rd POST itself
  for (const count of [2, 2]) {
    const tripped = await post({ observation });
    assert.equal(tripped.status, 503);
    assert.equal(tripped.json().error, "circuit_breaker_open");
    assert.equal(calls.count, count);
  }
  // GET is served without and then with the cache
  for (const _ of [0, 1]) {
    const res = await get();
    assert.equal(res.status, 200);
    assert.equal(res.json<WeatherSnapshot>().total_samples, 1);
    assert.equal(calls.count, 3);
  }
  // The row was saved tripped, without the observation, and a new Durable Object reads it
  const restarted = newDo({}, { EMBERCLINE_DAILY_WRITE_CAP: "1" });
  assert.equal(server.saved().circuit.daily_count, 2);
  assert.deepEqual(
    await server.readSlots(restarted),
    await server.readSlots(capped),
  );
  assert.equal((await observe(restarted)).status, 503);
  assert.equal(server.rowsWritten(), 2);

  // The next day, writes resume without the minutes that are over 60 minutes old
  clock.ms += day;
  const monthly = newDo({}, { EMBERCLINE_MONTHLY_WRITE_CAP: "3" });
  assert.equal((await observe(monthly)).status, 200);
  const nextDay = server.saved();
  assert.equal(nextDay.slots.length, 1);
  assert.equal(nextDay.circuit.daily_count, 1);
  assert.equal((await observe(monthly)).status, 503);

  // While every SQLite write fails, GET serves what is saved, without a corrupt slot
  const saved = server.saved();
  server.save({ ...saved, slots: [{}, ...saved.slots] });
  resetEdgeCircuitBreakerMemory();
  edge.clear();
  faults.write = true;
  try {
    const readOnly = newDo();
    const reader = server.connect(readOnly, { cached: false });
    const readTotal = async () => {
      const res = await reader.get();
      assert.equal(res.status, 200);
      return res.json<WeatherSnapshot>().total_samples;
    };
    assert.equal(await readTotal(), 1);
    // The caps no longer apply in the next month, so the write reaches SQLite
    clock.ms += 31 * day;
    assert.equal((await observe(readOnly)).status, 500);
    clock.ms -= 31 * day;
    assert.equal(await readTotal(), 1);
  } finally {
    faults.write = false;
    clock.ms -= day;
  }
});

test("leaves out corrupt parts of the saved row and counts nothing of a write that fails", async () => {
  server.reset();
  const { clock, faults, newDo, observe, readSlots } = server;
  const first = newDo();
  await observe(first, [{ age_seconds: 600 }, {}]);
  await observe(first);

  // One slot, the circuit state, or the whole row is corrupt
  const saved = server.saved();
  const [firstSlot, ...otherSlots] = saved.slots;
  assert.ok(firstSlot && otherSlots.length === 1);
  const { evictedSamples: _, ...slotWithoutEvicted } = firstSlot;
  const circuit = { ...saved.circuit, daily_count: -1 };
  for (const [payload, slots, dailyCount] of [
    [{ ...saved, slots: [slotWithoutEvicted] }, [], 2],
    [{ ...saved, slots: [null, 1, ...otherSlots] }, otherSlots, 2],
    [{ ...saved, circuit }, saved.slots, 0],
    ["{not-valid-json", [], 0],
    ["null", [], 0],
  ] as Array<[unknown, RingSlot[], number]>) {
    server.save(payload);
    const recovered = newDo();
    assert.deepEqual(await readSlots(recovered), slots);
    assert.equal((await observe(recovered)).status, 200);
    assert.equal(server.saved().circuit.daily_count, dailyCount + 1);
  }

  // Only the counts without a key of 3 parts are left out; the write counts and the trip stay
  const tripped = {
    ...saved.circuit,
    monthly_count: 700,
    tripped_until_ms: clock.ms + 1000,
  };
  server.save({
    slots: saved.slots.map((slot) => ({
      ...slot,
      counts: { "gpt-5|APAC|x|1": [9, 9], ...slot.counts },
      contextCounts: { "gpt-5|0_32k|x|1": [9, 9], ...slot.contextCounts },
    })),
    circuit: tripped,
  });
  const restored = newDo();
  assert.deepEqual(await readSlots(restored), saved.slots);
  assert.equal((await observe(restored)).status, 503);
  clock.ms += 1000;
  assert.equal((await observe(restored)).status, 200);
  assert.deepEqual(server.saved().circuit, {
    ...tripped,
    daily_count: 3,
    monthly_count: 701,
    tripped_until_ms: 0,
  });

  // A failed commit leaves no trace in the aggregate or the write counts
  const before = await readSlots(restored);
  faults.write = true;
  const rejected = await observe(restored, [{ model: "lost-model" }]);
  faults.write = false;
  assert.equal(rejected.status, 500);
  assert.deepEqual(await rejected.json(), {
    error: "internal_error",
    message: "Internal server error",
  });
  assert.deepEqual(await readSlots(restored), before);
  assert.equal((await observe(restored)).status, 200);
  assert.equal(server.saved().circuit.daily_count, 4);
  assert.equal(server.saved().circuit.monthly_count, 702);
});

test("counts observations in the minute they occurred with one row for each request", async () => {
  server.reset();
  const { clock, newDo, observe } = server;
  const minute = Math.floor(clock.ms / 60_000);
  const target = newDo();
  const readSlots = async (from: EmberclineWeatherDO) =>
    (await server.readSlots(from))
      .map((slot) => [
        minute - slot.minuteEpoch,
        Object.values(slot.counts).reduce((sum, pair) => sum + pair[1], 0),
        slot.evictedSamples,
      ])
      .sort(([a = 0], [b = 0]) => a - b);
  // Reading writes nothing, and no table exists before the first write
  assert.deepEqual(await readSlots(target), []);
  assert.equal(server.rowsWritten(), 0);

  assert.equal((await observe(target)).status, 200);
  const res = await observe(
    target,
    [
      { age_seconds: 0, context_tokens_band: "256k_plus" },
      {
        age_seconds: 1800,
        cache_hit: false,
        context_tokens_band: "32k_128k",
      },
      { age_seconds: 3600, cache_hit: false },
      {},
    ],
    { resolution_minutes: 1, window_minutes: 60 },
  );
  const { snapshot } = (await res.json()) as ObservationResponse;
  const bucket = snapshot?.series[0]?.buckets[0];
  assert.deepEqual([bucket?.hits, bucket?.total], [3, 5]);
  // Only the observations with a band are counted by band, from the smallest band
  assert.deepEqual(
    snapshot?.context_series.map((s) => [
      s.context_tokens_band,
      ...s.buckets.map((b) => [b.gap_min_seconds, b.hits, b.total]),
    ]),
    [
      ["32k_128k", [60, 0, 1]],
      ["256k_plus", [60, 1, 1]],
    ],
  );
  const expected = [
    [0, 3, 0],
    [30, 1, 0],
    [59, 1, 0],
  ];
  assert.deepEqual(await readSlots(target), expected);
  assert.deepEqual(await readSlots(newDo()), expected);
  assert.equal(server.rowsWritten(), 2);
  assert.deepEqual(
    server.all("SELECT id FROM weather_state").map((row) => row.id),
    [1],
  );
});

test("accepts 300 sends of a source in any 60 minutes, across isolates and salt changes, kept only in memory", async () => {
  server.reset();
  assert.equal(SOURCE_SEND_LIMIT, 300);
  assert.equal(SOURCE_WINDOW_MS, 3_600_000);
  const { clock } = server;
  const savedClockMs = clock.ms;
  // The salt changes 10 minutes after the first send, within the 20 minutes of sending
  clock.ms =
    Math.ceil(clock.ms / SOURCE_WINDOW_MS) * SOURCE_WINDOW_MS - 600_000;
  const startMs = clock.ms;
  const target = server.newDo();
  const isolates = [0, 1].map(() => server.connect(target, { cached: false }));
  const send = (i: number, ip = `2001:db8:77:1::${i.toString(16)}`) =>
    (isolates[i % 2] as (typeof isolates)[number]).post(
      { observation },
      { ip, continent: "AF" },
    );

  // One send in each salt period, and the counts of the others: 299 sends, one every 4 seconds
  const { sourceLimiter } = target as unknown as {
    sourceLimiter: SourceSendLimiter;
  };
  const sentAt = Array.from({ length: 299 }, (_, i) => startMs + i * 4000);
  for (const [isolate, times] of [
    sentAt.slice(0, 150),
    sentAt.slice(150),
  ].entries()) {
    clock.ms = times[0] as number;
    assert.equal((await send(isolate)).status, 200);
    const { current } = await sourceLimiter.hashSource(
      normalizeClientIp("2001:db8:77:1::1"),
      clock.ms,
    );
    const { acceptedAt } = current.period;
    assert.deepEqual([...acceptedAt], [[current.hash, [clock.ms]]]);
    acceptedAt.set(current.hash, times);
  }
  clock.ms = startMs + 299 * 4000;

  // One send is left for requests that arrive together
  const together = await Promise.all([send(0), send(1), send(2)]);
  assert.deepEqual(together.map((res) => res.status).sort(), [200, 429, 429]);
  const blocked = await send(1);
  assert.equal(blocked.status, 429);
  const retryAfter = (startMs + SOURCE_WINDOW_MS - clock.ms) / 1000;
  assert.equal(blocked.header("Retry-After"), String(retryAfter));
  assert.deepEqual(blocked.json(), {
    error: "rate_limit_exceeded",
    message: "Too many requests. Please retry later.",
    retry_after_seconds: retryAfter,
  });
  // A rejected send writes nothing, and another source is not limited
  assert.equal(server.rowsWritten(), 3);
  assert.equal((await send(0, "2001:db8:77:2::1")).status, 200);

  // Nothing but the aggregate and the circuit state is saved
  const saved = server.saved();
  assert.deepEqual(Object.keys(saved), ["slots", "circuit"]);
  assert.deepEqual(Object.keys(saved.circuit), [
    "utc_day",
    "daily_count",
    "utc_month",
    "monthly_count",
    "tripped_until_ms",
  ]);
  for (const slot of saved.slots) {
    assert.deepEqual(Object.keys(slot).sort(), [
      "contextCounts",
      "counts",
      "evictedContextSamples",
      "evictedSamples",
      "minuteEpoch",
    ]);
    assert.deepEqual(Object.keys(slot.counts), ["gpt-5|OTHER|1"]);
  }

  // Each send frees its place 60 minutes after it was accepted
  clock.ms = startMs + SOURCE_WINDOW_MS - 1;
  assert.equal((await send(0)).status, 429);
  clock.ms += 1;
  assert.equal((await send(0)).status, 200);
  const next = await send(1);
  assert.equal(next.status, 429);
  assert.equal(next.header("Retry-After"), "4");
  assert.equal(server.saved().circuit.daily_count, 5);

  // A full period forgets the source whose last accepted send is the oldest
  const bounded = new SourceSendLimiter({ maxSourcesPerPeriod: 2 });
  const accept = async (name: string, times: number) => {
    const source = await bounded.hashSource(name, clock.ms);
    for (let i = 0; i < times; i += 1) {
      bounded.recordAccepted(source, clock.ms);
    }
    return source;
  };
  const first = await accept("first", SOURCE_SEND_LIMIT);
  const second = await accept("second", SOURCE_SEND_LIMIT);
  assert.equal(bounded.retryAfterSeconds(first, clock.ms), 3600);
  await accept("third", 1);
  assert.equal(bounded.retryAfterSeconds(first, clock.ms), 0);
  assert.equal(bounded.retryAfterSeconds(second, clock.ms), 3600);
  clock.ms = savedClockMs;
});

test("answers dry_run like a recorded POST without recording, and gives GET and POST the same query results", async () => {
  server.reset();
  const { edge } = server;
  const { calls, post, get } = server.connect(server.newDo());
  const postOk = async (body: Record<string, unknown>, continent?: string) => {
    const res = await post(body, { continent });
    assert.equal(res.status, 200, res.text);
    return res.json<ObservationResponse>();
  };
  const single = { observation: { ...observation, model: "GPT-5-high" } };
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
        region: "APAC",
        gap_seconds: 60,
        gap_bucket_seconds: [60, 120],
        cache_hit: true,
        context_tokens_band: null,
      },
    ],
  });
  const batchDry = await postOk({ ...batch, dry_run: true });
  assert.equal(batchDry.recorded, false);
  assert.equal(batchDry.accepted_count, 5);
  assert.deepEqual(
    batchDry.interpreted.map((o) => [
      ...o.gap_bucket_seconds,
      o.cache_hit,
      o.context_tokens_band,
    ]),
    [
      [0, 60, false, "0_32k"],
      [0, 60, true, "0_32k"],
      [60, 120, false, "0_32k"],
      [3540, 3600, true, "0_32k"],
      [3540, 3600, false, "0_32k"],
    ],
  );
  assert.equal(calls.count, 0);

  // Recorded POSTs return the same interpretation, and it matches the aggregated buckets
  assert.deepEqual(await postOk(single), { ...singleDry, recorded: true });
  assert.deepEqual(await postOk({ ...batch, dry_run: false }), {
    ...batchDry,
    recorded: true,
  });

  // dry_run with a query reads the ring once, and then the edge cache
  const unseen = {
    observation: { ...observation, model: "unseen" },
    query: {},
    dry_run: true,
  };
  const { recorded, snapshot } = await postOk(unseen);
  assert.equal(recorded, false);
  assert.deepEqual((await postOk(unseen)).snapshot, snapshot);
  assert.equal(calls.count, 3);
  assert.ok(snapshot);
  assert.equal(snapshot.total_samples, 6);
  assert.equal(snapshot.gap_hit_rate, null);
  assert.equal(snapshot.available_models.includes("unseen"), false);
  for (const item of batchDry.interpreted) {
    assert.deepEqual(
      snapshot.series
        .find((entry) => entry.model === item.model)
        ?.buckets.map((b) => [b.gap_min_seconds, b.gap_max_seconds]),
      [item.gap_bucket_seconds],
    );
  }
  assert.equal(server.rowsWritten(), 2);

  // A recorded POST, a dry_run POST, and GET agree; one edge cache entry serves every gap
  const query = {
    model: "gpt-5",
    resolution_minutes: 5,
    window_minutes: 60,
    gap_seconds: 60,
  };
  const fromRecorded = (await postOk({ ...single, query })).snapshot;
  assert.ok(fromRecorded);
  assert.equal(fromRecorded.total_samples, 2);
  assert.equal(typeof fromRecorded.gap_hit_rate, "number");
  assert.deepEqual(fromRecorded.filters.gap_bucket_seconds, [0, 300]);
  edge.clear();
  const before = calls.count;
  const search = new URLSearchParams(
    Object.entries(query).map(([name, value]) => [name, String(value)]),
  );
  assert.deepEqual((await get(String(search))).json(), fromRecorded);
  assert.deepEqual(
    (await postOk({ ...single, query, dry_run: true })).snapshot,
    fromRecorded,
  );
  assert.equal((await get("gap_seconds=3600")).status, 200);
  assert.equal(calls.count, before + 1);

  // region=self is the region of the caller, which is always returned
  const regions = [
    ["NA", "NAM"],
    ["EU", "EUR"],
    ["OC", "APAC"],
    ["AF", "OTHER"],
  ] as const;
  const assertRegions = (
    snap: WeatherSnapshot | undefined,
    region: string,
    self: boolean,
  ) => {
    assert.equal(snap?.caller_region, region);
    assert.equal(snap?.filters.region, self ? region : null);
    if (self) {
      const shown = new Set(snap?.series.map((entry) => entry.region));
      assert.deepEqual([...shown], [region]);
    }
  };
  for (const [continent, region] of regions) {
    const self = await postOk(
      { ...single, query: { region: "self" } },
      continent,
    );
    assertRegions(self.snapshot, region, true);
  }
  // Callers from different regions get their own results from one cached ring
  edge.clear();
  const beforeRegions = calls.count;
  for (const [continent, region] of regions) {
    const dry = { ...single, dry_run: true };
    for (const self of [true, false]) {
      const fromPost = await postOk(
        { ...dry, query: self ? { region: "self" } : {} },
        continent,
      );
      assertRegions(fromPost.snapshot, region, self);
      const fromGet = await get(self ? "region=self" : "", { continent });
      assertRegions(fromGet.json<WeatherSnapshot>(), region, self);
    }
  }
  assert.equal(calls.count, beforeRegions + 1);
  assert.deepEqual([...edge.keys()], [RING_EDGE_CACHE_URL]);
});

test("answers uncaught exceptions of the Durable Object and the Worker with JSON 500", async () => {
  server.reset();
  const { faults, newDo } = server;
  const body = { error: "internal_error", message: "Internal server error" };
  faults.sql = true;
  const res = await newDo()
    .fetch(new Request("https://do.internal/internal/ring"))
    .finally(() => {
      faults.sql = false;
    });
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  assert.deepEqual(await res.json(), body);

  // The WEATHER_DO binding is missing
  const { send } = server.connect(newDo());
  const failed = await send(
    "weather",
    {},
    { EMBERCLINE_MIN_SERIES_SAMPLES: "0" },
  );
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.json(), body);
});

test("batches observations (max 64), commits cursors only after HTTP 2xx, reads back to the cursor, reports --status, and hardens URL/lock/stdin", async () => {
  const diskRoot = mkdtempSync(join(tmpdir(), "embercline-client-test-"));
  const memory = memoryFiles();
  const tmpRoot = memory.root;
  const convId = "11111111-2222-3333-4444-555555555555";
  const stateDir = join(diskRoot, "state-dir");
  const statePath = join(stateDir, "state.json");
  const noHooksPath = join(tmpRoot, "no-hooks.json");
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
        sent: Array<{
          model: string;
          gap_bucket_seconds: number[];
          hits: number;
          total: number;
        }>;
        server_version: string | null;
      } | null;
      conversations: Record<string, { last_step_index: number }>;
    };

  /** `sent` of accepted hits of gpt-5 with gaps under 60 s */
  const sentHits = (total: number) => [
    { model: "gpt-5", gap_bucket_seconds: [0, 60], hits: total, total },
  ];

  /** A row of a transcript: a response of 10,000 tokens, of which 8,000 were read from the cache */
  const responseRow = (step: number, epoch: number, extra = {}) =>
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: step,
      created_at: iso(epoch),
      model: "gpt-5-high",
      input_tokens: 2000,
      cache_read_tokens: 8000,
      ...extra,
    });
  const logsOf = (home: string, id: string) =>
    join(home, ".gemini/antigravity-cli/brain", id, ".system_generated/logs");

  // Build 67 PLANNER_RESPONSE rows -> step 1 (first_turn) + 66 accepted observations (steps 2..67)
  // Chunk 1 = 64 observations (steps 2..65), Chunk 2 = 2 observations (steps 66..67)
  const transcriptPath = join(logsOf(tmpRoot, convId), "transcript.jsonl");
  mkdirSync(dirname(transcriptPath), { recursive: true });
  const rows: string[] = [];
  const tokensOfStep: Record<number, object> = {
    1: { input_tokens: 10_000, cache_read_tokens: 0 },
    66: { input_tokens: 120_000 },
    67: { input_tokens: 28_000, cache_read_tokens: 100_000 },
  };
  for (let step = 1; step <= 67; step += 1) {
    rows.push(responseRow(step, nowSec - (70 - step) * 10, tokensOfStep[step]));
  }
  writeFileSync(transcriptPath, `${rows.join("\n")}\n`, "utf8");

  const receivedRequests: Array<{
    method: string;
    url: string;
    body: Record<string, unknown> | null;
  }> = [];
  let failOnPostNumber = -1;
  let postCounter = 0;
  let redirectMode = false;
  let onPost: (() => void) | null = null;
  let rejectWith: (() => Response) | null = null;
  let totalRequests = 0;
  const userAgents = new Set<string>();

  const baseUrl = "http://127.0.0.1:8787";
  const realFetch = globalThis.fetch;
  // Replaces the network: requests to any other origin fail like a refused connection
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    totalRequests += 1;
    if (url.origin !== baseUrl) {
      throw new TypeError("fetch failed");
    }
    const kind =
      init?.method !== "POST"
        ? "weather"
        : String(init.body).startsWith('{"observations"')
          ? "batch"
          : "single";
    userAgents.add(`${kind}: ${new Headers(init?.headers).get("user-agent")}`);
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
    const unavailable = `POST ${baseUrl}/api/v1/observations failed with HTTP 503`;
    // The variables of every run, which never leads to the files of the user
    const cliEnv = {
      HOME: tmpRoot,
      AGY_HOME_DIR: tmpRoot,
      AGY_HOOKS_FILE: noHooksPath,
      EMBERCLINE_STATE_FILE: join(tmpRoot, "cli-state/state.json"),
    };
    const runMainInProcess = async (
      cliArgs: string[],
      options: {
        envOverrides?: Record<string, string | undefined>;
        input?: string;
        onError?: (err: Error) => void;
      } = {},
    ) => {
      const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
      assert.ok(stdin);
      const input =
        options.input === undefined
          ? null
          : Readable.from([Buffer.from(options.input, "utf8")]);
      if (input !== null) {
        Object.defineProperty(process, "stdin", {
          value: input,
          configurable: true,
        });
      }
      try {
        const { stdout, stderr } = await asNode(
          cliArgs,
          { ...cliEnv, ...options.envOverrides },
          assert.fail,
          () =>
            runMain(cliArgs).catch((err: Error) => {
              if (options.onError === undefined) {
                throw err;
              }
              options.onError(err);
            }),
        );
        const stdinCutOff = input?.destroyed && !input.readableEnded;
        return { stdout, stderr, stdinCutOff };
      } finally {
        Object.defineProperty(process, "stdin", stdin);
      }
    };

    // On the disk: the state directory and file are private, and only 2xx moves the cursor
    failOnPostNumber = 1;
    const diskArgs = [
      ...["--send", "--transcript", transcriptPath],
      ...["--conversation-id", convId, "--url", baseUrl],
    ];
    const onDisk = { envOverrides: { EMBERCLINE_STATE_FILE: statePath } };
    await runMainInProcess(diskArgs, onDisk);
    assert.equal(
      readState(statePath).conversations[convId]?.last_step_index,
      1,
    );
    assert.equal(statSync(stateDir).mode & 0o777, 0o700);
    assert.equal(statSync(statePath).mode & 0o777, 0o600);
    failOnPostNumber = -1;

    // Both modes send up to 64 observations of 5 fields at a time; the final batch has the query if there
    // is one. The lock is held until the last save, each 2xx is saved before the next POST, and
    // age_seconds is measured at each POST: observations over 3,600 s old by then are passed over
    const realNow = Date.now;
    const heldPath = join(tmpRoot, "held-state", "state.json");
    const heldLock = `${heldPath}.lock`;
    const lastStep = () =>
      readState(heldPath).conversations[convId]?.last_step_index;
    const bodiesAfter = (before: number) =>
      receivedRequests.slice(before).map(({ body }) => {
        const { observations, ...rest } = body as {
          observations: Array<Record<string, unknown>>;
        };
        return { observations, rest };
      });
    for (const [modeArgs, rest] of [
      [["--send", "--transcript", transcriptPath], {}],
      [[transcriptPath, "--model", "gpt-5"], { query: { model: "gpt-5" } }],
    ] as Array<[string[], Record<string, unknown>]>) {
      let printed = "";
      const run = async () => {
        let error = "";
        const { stdout } = await runMainInProcess(
          [...modeArgs, "--url", baseUrl],
          {
            envOverrides: { EMBERCLINE_STATE_FILE: heldPath },
            onError: (err) => {
              error = err.message;
            },
          },
        );
        printed = stdout;
        return error;
      };
      const steps: Array<number | undefined | null> = [];
      let before = receivedRequests.length;
      let clockSec = nowSec;
      Date.now = () => clockSec * 1000;
      onPost = () => {
        assert.ok(existsSync(heldLock));
        steps.push(existsSync(heldPath) ? lastStep() : null);
        // Step 66 is 3,601 s old and step 67 is 3,591 s old at the second POST
        clockSec = nowSec + 3561;
      };
      try {
        assert.equal(await run(), "");
      } finally {
        onPost = null;
        Date.now = realNow;
      }
      // Only the mode with a query prints the snapshot
      const { total_samples } = JSON.parse(printed || "{}");
      assert.equal(total_samples, rest.query && 66);
      assert.deepEqual(steps, [null, 65]);
      assert.equal(existsSync(heldLock), false);
      const [first, second, ...others] = bodiesAfter(before);
      assert.ok(first && second);
      assert.deepEqual([first.rest, second.rest, others], [{}, rest, []]);
      assert.equal(first.observations.length, 64);
      for (const [sent, band] of [
        [first, "0_32k"],
        [second, "128k_256k"],
      ] as const) {
        for (const { age_seconds: _age, ...item } of sent.observations) {
          assert.deepEqual(item, {
            model: "gpt-5",
            gap_seconds: 10,
            cache_hit: true,
            context_tokens_band: band,
          });
        }
      }
      const ages = [first, second].map((sent) =>
        sent.observations.map((o) => o.age_seconds),
      );
      assert.deepEqual(ages[0]?.slice(0, 2), [680, 670]);
      assert.deepEqual(ages[1], [3591]);
      assert.equal(lastStep(), 67);
      const { last_send } = readState(heldPath);
      assert.equal(last_send?.result, "ok");
      assert.deepEqual(last_send?.sent, sentHits(65));

      // After a second POST that fails, only its 2 observations are sent again
      rmSync(heldPath);
      failOnPostNumber = postCounter + 2;
      assert.equal(await run(), rest.query ? unavailable : "");
      assert.equal(lastStep(), 65);
      // One last_send per run: result of the latest POST, last accepted epoch, breakdown of all accepted
      const { attempted_epoch, ok_epoch, ...failed } =
        readState(heldPath).last_send ?? assert.fail("last_send is null");
      assert.deepEqual(failed, {
        result: "http_error",
        http_status: 503,
        sent: sentHits(64),
        server_version: null,
      });
      assert.ok(ok_epoch !== null && ok_epoch <= attempted_epoch);
      before = receivedRequests.length;
      assert.equal(await run(), "");
      const [resent, ...none] = bodiesAfter(before);
      assert.deepEqual([resent?.observations.length, none], [2, []]);
      assert.deepEqual(resent?.rest, rest);
      assert.equal(lastStep(), 67);

      // A run whose lock was taken over neither saves nor sends any more
      rmSync(heldPath);
      onPost = () => {
        writeFileSync(`${heldLock}.other`, "1\n", "utf8");
        renameSync(`${heldLock}.other`, heldLock);
      };
      const postsBefore = postCounter;
      try {
        assert.match(await run(), /Lost the state lock/);
      } finally {
        onPost = null;
      }
      assert.equal(postCounter, postsBefore + 1);
      assert.equal(existsSync(heldPath), false);
      assert.equal(readFileSync(heldLock, "utf8"), "1\n");
      rmSync(join(tmpRoot, "held-state"), { recursive: true });
    }

    // 4. Lock 60s TTL recovery (even with alive PID) and (dev, ino) ownership-checked release
    assert.equal(LOCK_STALE_TTL_MS, 60_000);
    const lockTestPath = join(diskRoot, "lock-test", "state.json.lock");
    mkdirSync(join(diskRoot, "lock-test"), { recursive: true });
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
      diskRoot,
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

    // 5. --record sends a turn that can be measured against the last one of its conversation
    const recordArgs = words(
      `--record --conversation a --started-at ${nowSec} --model gpt-5 --total-input-tokens 30661 --cache-read-tokens 11578 --url ${baseUrl}`,
    );
    const testSendArgs = [...recordArgs, "--test-send"];
    /** Saves a last turn next to a state file, 45 seconds before the turn of `recordArgs` */
    const seedTurn = (stateFile: string) => {
      const digest = createHash("sha256").update("a").digest("hex");
      const turn = {
        last_epoch: nowSec - 45,
        last_model: "gpt-5",
        last_total_tokens: 11577,
        updated_epoch: nowSec,
      };
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(
        join(dirname(stateFile), "record-conversations.json"),
        JSON.stringify({
          version: 1,
          conversations: { [`live:${digest}`]: turn, [`test:${digest}`]: turn },
        }),
      );
    };
    const lastBody = () => receivedRequests.at(-1)?.body;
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
    seedTurn(recordEnv.EMBERCLINE_STATE_FILE);
    const recTestSend = await runMainInProcess(testSendArgs, {
      envOverrides: recordEnv,
    });
    assert.deepEqual(readdirSync(recordHome), ["record-conversations.json"]);
    assert.equal(await lastRecord(), null);
    assert.equal(JSON.parse(recTestSend.stdout).recorded, false);
    const turnBody = () => {
      const { observation } = lastBody() as {
        observation: { age_seconds: number };
      };
      const { age_seconds } = observation;
      assert.ok(age_seconds >= 0);
      return {
        observation: {
          model: "gpt-5",
          gap_seconds: 45,
          age_seconds,
          cache_hit: true,
          context_tokens_band: "0_32k",
        },
      };
    };
    assert.deepEqual(lastBody(), { ...turnBody(), dry_run: true });
    const recordTurn = (url = baseUrl) => {
      seedTurn(recordEnv.EMBERCLINE_STATE_FILE);
      return runMainInProcess([...recordArgs.slice(0, -1), url], {
        envOverrides: recordEnv,
      });
    };
    await recordTurn();
    assert.deepEqual(lastBody(), turnBody());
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
    assert.deepEqual(readdirSync(recordHome).sort(), [
      "record-conversations.json",
      "record-status.json",
    ]);

    // Failures replace the result and keep ok_epoch; an older attempt does not replace a newer one
    const storeRecord = (last_record: object) =>
      writeFileSync(recordPath, JSON.stringify({ version: 1, last_record }));
    storeRecord({ ...okRecord, attempted_epoch: 5, ok_epoch: 5 });
    try {
      for (const status of [503, 403]) {
        rejectWith = () => new Response("", { status });
        await assert.rejects(recordTurn());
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
    await assert.rejects(recordTurn("http://127.0.0.1:1"));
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
    await recordTurn();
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
    await recordTurn();
    assert.equal((await lastRecord()).result, "ok");

    // A result that cannot be saved is a warning; the accepted POST still succeeds
    rmSync(recordPath);
    mkdirSync(recordPath);
    const unsaved = await recordTurn();
    assert.equal(JSON.parse(unsaved.stdout).accepted, true);
    assert.match(
      unsaved.stderr,
      /^embercline-hook: warning: could not save the send result to [^\n]+\n$/,
    );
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
        startedAt = nowSec,
      ) => [
        "--record",
        "--conversation",
        conversation,
        "--started-at",
        String(startedAt),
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
        {
          model = "gpt-5-high",
          conversation = name,
          testSend = false,
          startedAt = nowEpoch,
        } = {},
      ) =>
        recordConversationTurn({
          turn: buildConversationTurn(
            parseArgs(turnArgs(model, total, conversation, startedAt)),
            startedAt,
          ),
          endpointUrl: baseUrl,
          statePath: convState,
          testSend,
          clock: () => nowEpoch,
        });
      const skipped = (reason: string) => ({ skipped: true, reason });
      const stored = () => JSON.parse(readFileSync(file, "utf8"));
      const sentBody = (gap: number, age = 0, band = "0_32k") => ({
        observation: {
          model: "gpt-5",
          gap_seconds: gap,
          age_seconds: age,
          cache_hit: false,
          context_tokens_band: band,
        },
      });

      // Rejected arguments neither send nor write
      const requestsBefore = totalRequests;
      for (const [bad, message] of [
        [turnArgs("gpt-5", 9, ""), /non-empty name/],
        [turnArgs("bad/model", 9), /Invalid --model/],
        [turnArgs("gpt-5", 0), /--total-input-tokens must be >= 1/],
        [turnArgs("gpt-5", -1), /Invalid integer for --total-input-tokens/],
        [
          turnArgs("gpt-5", 9).with(-1, "-1"),
          /Invalid integer for --cache-read-tokens/,
        ],
        [
          turnArgs("gpt-5", 9).with(-1, "10"),
          /--cache-read-tokens must be <= 9 /,
        ],
        [["--read-only", "--total-input-tokens", "9"], /only supported with/],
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
      // Both times run from the start of the request, not from the end of a 60-second response
      assert.deepEqual(
        await at(t, 5000, { startedAt: t - 65 }),
        skipped("first_turn"),
      );
      assert.deepEqual(stored(), {
        version: 1,
        conversations: {
          [`live:${digest}`]: {
            last_epoch: t - 65,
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
        assert.deepEqual(memory.temporary(), []);
      };
      try {
        assert.equal(
          (await at(t, 6000, { model: " GPT-5-High ", startedAt: t - 60 }))
            .accepted,
          true,
        );
      } finally {
        onPost = null;
      }
      assert.deepEqual(lastBody(), sentBody(5, 60));
      const sentTurn = stored().conversations[`live:${digest}`];
      assert.equal(sentTurn.last_epoch, t - 60);
      assert.equal(sentTurn.updated_epoch, t);
      const sentRecord = JSON.parse(readFileSync(status, "utf8"));
      assert.equal(sentRecord.last_record.result, "ok");

      for (const [epoch, total, model, reason] of [
        [t + 10, 7000, "gpt-6-high", "model_mismatch"],
        [t + 20, 128_000, "gpt-6-low", "model_mismatch"],
        [t + 30, 127_999, "gpt-6-low", "input_tokens_decreased"],
      ] as const) {
        assert.deepEqual(await at(epoch, total, { model }), skipped(reason));
      }
      assert.equal(
        (await at(t + 41, 128_500, { model: "gpt-6-low" })).accepted,
        true,
      );
      assert.deepEqual(lastBody(), {
        observation: {
          ...sentBody(11, 0, "32k_128k").observation,
          model: "gpt-6",
        },
      });

      // Skipped turns are saved without the reason and keep ok_epoch
      const late = t + 41 + 3601;
      const model = "gpt-6-low";
      assert.deepEqual(await at(late, 4100, { model }), skipped("first_turn"));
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

      // A request that is too old once the lock is held changes nothing; 3,600 seconds is accepted
      await at(late, 5000, { startedAt: late - 3600 });
      const files = () => [file, status].map((f) => readFileSync(f, "utf8"));
      const filesBefore = files();
      await assert.rejects(
        at(late + 1, 5000, { startedAt: late - 3600 }),
        /--started-at must be at most 3600 seconds ago/,
      );
      assert.deepEqual(files(), filesBefore);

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
      assert.deepEqual(lastBody(), sentBody(3));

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
        ...sentBody(1),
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

    // While the Stop hook is registered, --record stops before any request, write, or spawn
    {
      const dir = join(tmpRoot, "registered-home");
      const hooks = join(dir, "hooks.json");
      const registered = JSON.stringify({
        embercline: { Stop: [{ command: "x" }] },
      });
      mkdirSync(dir);
      const run = (cliArgs: string[]) =>
        runMainInProcess(cliArgs, {
          envOverrides: {
            AGY_HOOKS_FILE: hooks,
            EMBERCLINE_STATE_FILE: join(dir, "state.json"),
          },
        });
      const records = [recordArgs, [...recordArgs, "--detach"]];
      let spawns = 0;
      let spawnedArgs: string[] = [];
      let spawnedEnv: NodeJS.ProcessEnv | undefined;
      const realSpawn = childProcess.spawn;
      childProcess.spawn = ((
        _: string,
        args: string[],
        options: SpawnOptions,
      ) => {
        spawns++;
        spawnedArgs = args;
        spawnedEnv = options.env;
        return { on() {}, unref() {} };
      }) as unknown as typeof childProcess.spawn;
      syncBuiltinESMExports();
      try {
        const before = totalRequests;
        // So do a missing or invalid argument and --gap without a registration
        const startedAt = (value: string) =>
          recordArgs.with(recordArgs.indexOf("--started-at") + 1, value);
        for (const [bad, message] of [
          ...[
            "--conversation",
            "--started-at",
            "--model",
            "--total-input-tokens",
            "--cache-read-tokens",
          ].map((flag) => [
            recordArgs.toSpliced(recordArgs.indexOf(flag), 2),
            new RegExp(`--record requires ${flag} <`),
          ]),
          [[...recordArgs, "--gap", "1"], /--gap is only supported with/],
          [startedAt(""), /Invalid integer for --started-at/],
          [startedAt("abc"), /Invalid integer for --started-at/],
          [startedAt("1.5"), /Invalid integer for --started-at/],
          [startedAt("-1"), /Invalid integer for --started-at/],
          [startedAt("0"), /--started-at must be >= 1/],
          [startedAt(String(nowSec + 1000)), /not be in the future/],
          [startedAt(String(nowSec - 3601)), /at most 3600 seconds ago/],
        ] as Array<[string[], RegExp]>) {
          for (const args of [bad, [...bad, "--detach"]]) {
            await assert.rejects(run(args), message);
          }
        }
        await assert.rejects(
          run(["--read-only", "--started-at", String(nowSec)]),
          /only supported with --record$/,
        );
        assert.deepEqual(readdirSync(dir), []);
        for (const [contents, message] of [
          [registered, /twice.+--read-only.+--no-hook.+--test-send/s],
          ["{", /is not valid JSON$/],
        ] as const) {
          writeFileSync(hooks, contents);
          for (const args of records) {
            await assert.rejects(run(args), message);
          }
        }
        assert.equal(totalRequests, before);
        assert.equal(spawns, 0);
        assert.deepEqual(readdirSync(dir), ["hooks.json"]);

        writeFileSync(hooks, registered);
        seedTurn(join(dir, "state.json"));
        await run(testSendArgs);
        assert.equal(totalRequests, before + 1);

        // A link without a target is not a registration
        rmSync(hooks);
        symlinkSync("missing.json", hooks);
        await run(recordArgs);
        assert.equal(totalRequests, before + 2);
        await run([...recordArgs, "--detach"]);
        assert.equal(totalRequests, before + 2);
        assert.equal(spawns, 1);
        assert.deepEqual(
          parseArgs(spawnedArgs.slice(1)),
          parseArgs(recordArgs),
        );

        // Only with a proxy variable does a child get more than the environment of its parent.
        // A proxy that cannot be used stops every run by hand before a request, write, or spawn,
        // and the --send child of the hook records the failure.
        const proxyEnv = {
          ...cliEnv,
          AGY_HOME_DIR: tmpRoot,
          EMBERCLINE_STATE_FILE: join(dir, "proxy/state.json"),
        };
        const send = ["--transcript", transcriptPath, "--url", baseUrl];
        const childEnv = async (args: string[], added: NodeJS.ProcessEnv) => {
          const env = { ...proxyEnv, ...added };
          spawnedEnv = undefined;
          await runMainInProcess(args, { envOverrides: env });
          const childOnly = Object.entries(spawnedEnv ?? {}).filter(
            ([name]) => !(name in env),
          );
          return Object.fromEntries(childOnly);
        };
        const usable = { https_proxy: "http://127.0.0.1:1" };
        for (const args of [
          ["--hook", ...send],
          [...recordArgs, "--detach"],
        ]) {
          assert.deepEqual(await childEnv(args, { HTTP_PROXY: "" }), {});
          assert.deepEqual(await childEnv(args, usable), {
            NODE_USE_ENV_PROXY: "1",
          });
        }
        await childEnv(["--hook", ...send], usable);
        const sendArgs = spawnedArgs.slice(1);
        const byHand = [
          send,
          ["--read-only", "--url", baseUrl],
          sendArgs,
          recordArgs,
          testSendArgs,
        ];
        const proxyState = join(dir, "proxy");
        const beforeProxy = totalRequests;
        const spawnsBefore = spawns;

        // Every run by hand is replaced by the same run with the setting, before anything else
        const { execve, versions } = process;
        process.execve = ((file: string, args: string[], env: object) => {
          throw Object.assign(new Error("replaced"), { file, args, env });
        }) as unknown as typeof process.execve;
        try {
          for (const args of byHand) {
            const env = { ...proxyEnv, ...usable };
            await assert.rejects(
              runMainInProcess(args, { envOverrides: env }),
              {
                message: "replaced",
                file: process.execPath,
                args: [
                  process.execPath,
                  ...process.execArgv,
                  "--disable-warning=UNDICI-EHPA",
                  join(import.meta.dirname, "../client/embercline-hook.mjs"),
                  ...args,
                ],
                env: { ...env, NODE_USE_ENV_PROXY: "1" },
              },
            );
          }
          assert.equal(totalRequests, beforeProxy);
          assert.equal(existsSync(proxyState), false);
          await runMainInProcess(["--read-only", "--url", baseUrl], {
            envOverrides: { ...proxyEnv, ...usable, NODE_USE_ENV_PROXY: "1" },
          });
          assert.equal(totalRequests, beforeProxy + 1);
        } finally {
          process.execve = execve;
        }

        for (const [node, unusable, problem] of [
          [
            "22.20.0",
            usable,
            "this Node.js (22.20.0) cannot use the proxy set in the environment; it needs Node.js 22.21.0 or later in the 22 series, or 24.0.0 or later",
          ],
          [
            versions.node,
            { HTTPS_PROXY: "proxy:8080" },
            "HTTPS_PROXY must be an http:// or https:// URL",
          ],
        ] as Array<[string, NodeJS.ProcessEnv, string]>) {
          Object.defineProperty(process, "versions", {
            value: { ...versions, node },
            configurable: true,
          });
          try {
            const env = { ...proxyEnv, ...unusable };
            for (const args of [...byHand, [...recordArgs, "--detach"]]) {
              await assert.rejects(
                runMainInProcess(args, { envOverrides: env }),
                { message: problem },
              );
            }
            assert.equal(spawns, spawnsBefore);
            assert.equal(existsSync(proxyState), false);
            const added = await childEnv(["--hook", ...send], unusable);
            await runMainInProcess(sendArgs, {
              envOverrides: { ...env, ...added },
            });
            const failed = readState(proxyEnv.EMBERCLINE_STATE_FILE).last_send;
            assert.equal(failed?.result, "network_error");
            const status = await runMainInProcess(["--status"], {
              envOverrides: env,
            });
            assert.deepEqual(JSON.parse(status.stdout).last_send, failed);
            assert.equal(status.stderr, `embercline-hook: ${problem}\n`);
          } finally {
            Object.defineProperty(process, "versions", {
              value: versions,
              configurable: true,
            });
          }
          rmSync(proxyState, { recursive: true });
          spawns = spawnsBefore;
        }
        assert.equal(totalRequests, beforeProxy + 1);
        for (const [version, supported] of [
          ["22.0.0", false],
          ["22.20.1", false],
          ["22.21.0", true],
          ["23.11.0", false],
          ["24.0.0", true],
        ] as const) {
          assert.equal(supportsEnvProxy(version), supported, version);
        }
        assert.throws(() => supportsEnvProxy("24"), /Invalid Node.js version/);
      } finally {
        childProcess.spawn = realSpawn;
        syncBuiltinESMExports();
      }
    }

    // --gap is a query filter: same condition via POST query (unsent > 0), GET (unsent = 0), and --read-only
    const gapEnv = {
      AGY_HOME_DIR: tmpRoot,
      EMBERCLINE_STATE_FILE: join(tmpRoot, "gap-state", "state.json"),
    };
    const gapArgs = [
      ...["--resolution", "5", "--window", "60", "--gap", "420"],
      ...["--model", "gpt-5", "--url", baseUrl],
    ];
    const lastRequest = () => receivedRequests.at(-1);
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
          recordArgs,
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
        seedTurn(rejectedStatePath);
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
    assert.equal(rejectedState.conversations[convId]?.last_step_index ?? 1, 1);
    rejectWith = () => Response.json(rejection(7), { status: 400 });
    seedTurn(rejectedStatePath);
    const rejectedRun = await runEntry(
      join(import.meta.dirname, "../client/embercline-hook.mjs"),
      testSendArgs,
      { ...process.env, ...cliEnv, ...rejectedEnv },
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
      const record = [...recordArgs.slice(0, -1), updateUrl];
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
        const stateFile = join(updateHome, `${runs++}`, "state.json");
        if (cliArgs.includes("--record")) {
          seedTurn(stateFile);
        }
        const env = {
          AGY_HOME_DIR: tmpRoot,
          AGY_HOOKS_FILE: hooksPath,
          EMBERCLINE_CONFIG_FILE: configPath,
          EMBERCLINE_STATE_FILE: stateFile,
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
        const savedVersion = () =>
          readState(join(updateHome, `${runs - 1}`, "state.json")).last_send
            ?.server_version;
        for (const cliArgs of manualModes) {
          const same = await run(cliArgs, 200, CLIENT_VERSION);
          if (cliArgs === sender) {
            assert.equal(savedVersion(), CLIENT_VERSION);
          }
          assert.equal(same.stderr, "");
          const updated = await run(cliArgs, 200, other);
          assert.equal(updated.stderr, notice);
          assert.equal(updated.stdout, same.stdout);
          const rejected = await run(cliArgs, 400, other);
          assert.equal(rejected.stderr, notice);
          assert.equal(rejected.stdout, "");
          if (cliArgs === sender) {
            assert.equal(savedVersion(), other);
          }
        }
        const [readOnly = []] = manualModes;
        const long = `9\u009b${"9".repeat(60)}`;
        const longSaved = `9\uFFFD${"9".repeat(30)}`;
        const shortTranscript = join(updateHome, "transcript.jsonl");
        writeFileSync(shortTranscript, `${rows.slice(0, 2).join("\n")}\n`);
        const sendOne = [
          ...["--send", "--transcript", shortTranscript],
          ...["--conversation-id", convId, "--url", updateUrl],
        ];
        for (const [version, saved] of [
          [other, other],
          [long, longSaved],
          ["", null],
          ["\u009b", null],
        ] as Array<[string, string | null]>) {
          const { stderr } = await run(sendOne, 200, version);
          assert.equal(stderr, "");
          assert.equal(savedVersion(), saved);
          if (saved === null) {
            assert.equal((await run(readOnly, 200, version)).stderr, "");
          }
        }
        assert.equal((await run(readOnly, 200, null)).stderr, "");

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
        assert.equal(
          (await run(readOnly, 200, long)).stderr,
          `${versions} ${longSaved}; to update: ${savedCommand} --no-hook\n`,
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

    // An unknown option stops every mode, and two modes do not combine (0 HTTP requests)
    const countBeforeBadRecord = receivedRequests.length;
    await assert.rejects(
      runMainInProcess(["--read-only", ...recordArgs]),
      /Conflicting mode flag: --record/,
    );
    for (const mode of [
      [],
      ["--send"],
      ["--dry-run"],
      ["--read-only"],
      recordArgs,
    ]) {
      await assert.rejects(
        runMainInProcess([...mode, "--url", baseUrl, "--unknown", "x"]),
        { message: "Unknown option: --unknown" },
      );
    }
    assert.equal(receivedRequests.length, countBeforeBadRecord);

    // 6. HTTPS mandatory + loopback HTTP only + redirect: "error"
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

    const turnObservation = {
      model: "gpt-5",
      gap_seconds: 45,
      age_seconds: 0,
      cache_hit: true,
      context_tokens_band: "0_32k" as const,
    };
    redirectMode = true;
    await assert.rejects(() =>
      postRecordObservation(baseUrl, turnObservation, false, () => {}),
    );
    await assert.rejects(() => fetchWeatherSnapshot(baseUrl, {}, () => {}));
    redirectMode = false;

    // 7. --hook always emits {}\n and exits 0 under missing config, corrupt config, invalid stdin, and >64 KiB stdin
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
    assert.equal(hookOversizeStdin.stdinCutOff, true);

    // 8. Invalid query args & --settings-hash outside --dry-run fail fast without creating state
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

    // 9. --status: no network, no writes, and matching counts in each delivery state
    const statusHome = join(tmpRoot, "status-home");
    const statusLogs = logsOf(statusHome, convId);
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
      notice = "",
    ) => {
      const filesBefore = listFiles();
      const requestsBefore = totalRequests;
      const startedSec = Math.floor(Date.now() / 1000);
      const { stdout, stderr } = await runMainInProcess(["--status"], {
        envOverrides: statusEnv,
      });
      assert.equal(stderr, notice);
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
      sent: [],
      server_version: null,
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
      sent: sentHits(2),
      server_version: null,
    });

    // A later failure keeps ok_epoch and server_version; an attempt older than the stored one does
    // not replace it. --status names the update command only while server_version is another one
    const agedState = readState(statusState);
    const agedSend = {
      ...delivered,
      attempted_epoch: 5,
      ok_epoch: 5,
      server_version: "9.9.9",
    };
    writeFileSync(
      statusState,
      JSON.stringify({ ...agedState, last_send: agedSend }),
    );
    failOnPostNumber = postCounter + 1;
    await sendStatusTranscript(4, baseUrl);
    const failed = await checkStatus(
      4,
      {
        sent_steps: 2,
        pending_observations: 1,
      },
      `embercline-hook: this client is version ${CLIENT_VERSION}, but the server provides 9.9.9; to update: curl -fsSL '${baseUrl}/install.sh' | sh -s -- --url '${baseUrl}' --no-hook\n`,
    );
    assert.ok(failed.attempted_epoch >= nowSec);
    assert.deepEqual(failed, {
      attempted_epoch: failed.attempted_epoch,
      ok_epoch: 5,
      result: "http_error",
      http_status: 503,
      sent: [],
      server_version: "9.9.9",
    });
    const newerSend = {
      ...failed,
      attempted_epoch: nowSec + 1000,
      server_version: CLIENT_VERSION,
    };
    writeFileSync(
      statusState,
      JSON.stringify({ ...agedState, last_send: newerSend }),
    );
    await sendStatusTranscript(4, "http://127.0.0.1:1");
    assert.deepEqual(
      await checkStatus(4, { sent_steps: 2, pending_observations: 1 }),
      newerSend,
    );

    const [entry] = sentHits(2);
    const later = { ...entry, gap_bucket_seconds: [60, 120] };
    const { sent: _sent, ...withoutSent } = delivered;
    const { server_version: _version, ...withoutVersion } = delivered;
    for (const last_send of [
      withoutSent,
      { ...delivered, other: 1 },
      withoutVersion,
      ...[1, "", " 9.9.9", "9.9\u001b9", "9".repeat(33)].map(
        (server_version) => ({ ...delivered, server_version }),
      ),
      { ...delivered, ok_epoch: null, result: "http_error" },
      ...[
        [later, entry],
        [entry, entry],
        [{ ...entry, model: "" }],
        [{ ...entry, model: "m".repeat(65) }],
        [{ ...entry, gap_bucket_seconds: [30, 90] }],
        [{ ...entry, gap_bucket_seconds: [0, 120] }],
        [{ ...entry, gap_bucket_seconds: [3600, 3660] }],
        [{ ...entry, region: "APAC" }],
        [{ ...entry, hits: 3 }],
        [{ ...entry, hits: 0, total: 0 }],
      ].map((sent) => ({ ...delivered, sent })),
    ]) {
      writeFileSync(statusState, JSON.stringify({ ...agedState, last_send }));
      await assert.rejects(
        runMainInProcess(["--status"], { envOverrides: statusEnv }),
        /has a malformed "last_send"; re-run install\.sh/,
        JSON.stringify(last_send),
      );
    }
    writeFileSync(
      statusState,
      JSON.stringify({ ...agedState, last_send: withoutVersion }),
    );
    assert.equal(prepareStateFile(statusState, false), "recreated");
    assert.equal(readState(statusState).last_send, null);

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
    assert.match(hookHelp, / sent: .*hits and\n +total per model /);
    assert.match(
      hookHelp,
      /input_too_short \(previous total\n +input below 4101\)/,
    );
    assert.match(hookHelp, /--started-at <sec> +Unix epoch seconds when /);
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
        `${responseRow(step, nowSec - ago, extra)}\n`;
      const filler = (bytes: number) =>
        `${JSON.stringify({ type: "TOOL", text: "x".repeat(bytes) })}\n`;
      const writeConv = (n: number, text: string) => {
        const id = `22222222-2222-3333-4444-${String(n).padStart(12, "0")}`;
        const dir = logsOf(longDir, id);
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
          Object.values(readState(longState).conversations)[0]?.last_step_index,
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
      const logs = logsOf(home, convId);
      mkdirSync(logs, { recursive: true });
      const transcript = join(logs, "transcript.jsonl");
      const installedAt = nowSec - 100;
      const turns = (...offsets: number[]) =>
        writeFileSync(
          transcript,
          offsets
            .map((offset, i) => `${responseRow(i + 1, installedAt + offset)}\n`)
            .join(""),
          "utf8",
        );
      const install = (file: string) => {
        const realNow = Date.now;
        Date.now = () => installedAt * 1000;
        try {
          return prepareStateFile(file, false);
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
        const dir = logsOf(home, id);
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
        readdirSync(home, { recursive: true, withFileTypes: true }).map((e) => {
          const file = join(e.parentPath, e.name);
          const { mtimeMs, ino } = statSync(file);
          return [
            file,
            mtimeMs,
            ino,
            e.isFile() ? readFileSync(file, "utf8") : null,
          ];
        });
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
          .map((r, i, posts) => {
            assert.equal("query" in (r.body ?? {}), i === posts.length - 1);
            return { observations: r.body?.observations };
          });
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
          responseRow(i + 1, installedAt + offset),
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
        batches.map((b: { observations: unknown[] }) => b.observations.length),
        [64, 3],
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

    // 9e. --send delivers what other conversations could not send, in batches that span conversations;
    // an HTTP 400 drops the conversations it points at, any other failure ends the run; a transcript
    // outside brain/ is included once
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
      // Each conversation is recognized by the gap of its observations
      const writeConv = (
        name: string,
        gap: number,
        { dir, count = 1 }: { dir?: string; count?: number } = {},
      ) => {
        const logs = dir ?? logsOf(home, idOf(name));
        mkdirSync(logs, { recursive: true });
        const file = join(logs, "transcript.jsonl");
        const lines = Array.from({ length: count + 1 }, (_, i) =>
          responseRow(i + 1, nowSec - 100 - (count - i) * gap),
        );
        writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
        utimesSync(file, nowSec - 100 + gap, nowSec - 100 + gap);
        return file;
      };
      const run = async (cliArgs: string[]) => {
        const before = receivedRequests.length;
        const requestsBefore = totalRequests;
        let error: string | null = null;
        const { stdout } = await runMainInProcess(
          [...cliArgs, "--url", baseUrl],
          {
            envOverrides: env,
            onError: (err) => {
              error = err.message;
            },
          },
        );
        assert.ok(error === null || stdout === "");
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
          (await runMainInProcess(["--status"], { envOverrides: env })).stdout,
        ).recent.pending_observations;
      const refuse = () => {
        throw new TypeError("fetch failed");
      };
      const status = (code: number) => () =>
        Response.json({ error: "x" }, { status: code });
      const rejectAt =
        (...indexes: number[]) =>
        () =>
          Response.json(
            { errors: indexes.map((index) => ({ index })) },
            { status: 400 },
          );
      const stepOf = (name: string) =>
        readState(stateFile).conversations[idOf(name)]?.last_step_index;

      try {
        // A fails to send; the next --send, for B, delivers both
        const fileA = writeConv("a", 11);
        rejectWith = refuse;
        assert.equal((await send(fileA)).requests, 1);
        rejectWith = null;
        assert.deepEqual(await send(writeConv("b", 22)), {
          error: null,
          requests: 1,
          gaps: [11, 22],
        });
        assert.equal(await pending(), 0);

        // With C, D, and E unsent, a failure of the first POST ends the run
        writeConv("c", 33, { count: 64 });
        writeConv("d", 44);
        const fileE = writeConv("e", 55);
        for (const [respond, httpStatus, cliArgs, silent] of [
          [refuse, null, sendArgsOf(fileE), true],
          [status(429), 429, sendArgsOf(fileE), true],
          [status(503), 503, sendArgsOf(fileE), true],
          [status(503), 503, [], false],
          [rejectAt(), 400, sendArgsOf(fileE), false],
          [rejectAt(-1, 64), 400, [], false],
        ] as Array<[() => Response, number | null, string[], boolean]>) {
          rejectWith = respond;
          const failed = await run(cliArgs);
          assert.equal(failed.requests, 1);
          assert.equal(failed.error === null, silent);
          assert.equal(stepOf("c"), 1);
          const { last_send } = readState(stateFile);
          assert.equal(last_send?.http_status, httpStatus);
          assert.deepEqual(last_send?.sent, []);
        }

        // The batch of C is accepted before that of D and E fails: only the cursor of C passes its observations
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
          gaps: Array(64).fill(33),
        });
        assert.deepEqual(["c", "d", "e"].map(stepOf), [65, 1, 1]);
        const partial = readState(stateFile).last_send;
        assert.equal(partial?.http_status, 503);
        assert.deepEqual(partial?.sent, sentHits(64));

        // HTTP 400 for D and 6 does not keep E and 7 of the same batch from being sent, and is still reported
        writeConv("6", 60);
        writeConv("7", 70);
        answerInOrder(rejectAt(0, 2, 2));
        assert.deepEqual(await send(fileE), {
          error: statusLine,
          requests: 2,
          gaps: [55, 70],
        });
        assert.deepEqual(["d", "e", "6", "7"].map(stepOf), [1, 2, 1, 2]);
        assert.equal(readState(stateFile).last_send?.result, "ok");
        answerInOrder(rejectAt(1));
        assert.deepEqual(await run([]), {
          error: statusLine,
          requests: 2,
          gaps: [44],
        });
        onPost = null;
        rejectWith = null;

        // F, outside brain/, is sent once, with the others
        const fileF = writeConv("f", 66, {
          dir: join(home, "elsewhere"),
        });
        const idArgs = (name: string) => ["--conversation-id", idOf(name)];
        assert.deepEqual((await send(fileF, ...idArgs("f"))).gaps, [60, 66]);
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

        // Accepted observations are counted per model and minute, in the order of the server's cells
        const writeTurns = (
          name: string,
          model: string,
          turns: Array<[ago: number, cached: number]>,
        ) => {
          const file = writeConv(name, 0);
          const lines = turns.map(([ago, cached], i) =>
            responseRow(i + 1, nowSec - ago, {
              model,
              input_tokens: 10_000 - cached,
              cache_read_tokens: cached,
            }),
          );
          writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
          return file;
        };
        writeTurns("0", "gpt_5-high", [
          [3650, 0],
          [50, 8000],
          [50, 8000],
        ]);
        const mixed = writeTurns("8", "gpt-5-high", [
          [400, 0],
          [341, 8000],
          [281, 0],
          [221, 8000],
        ]);
        assert.equal((await send(mixed)).error, null);
        assert.deepEqual(
          readState(stateFile).last_send?.sent.map((e) => [
            e.model,
            ...e.gap_bucket_seconds,
            e.hits,
            e.total,
          ]),
          [
            ["gpt_5", 0, 60, 1, 1],
            ["gpt_5", 3540, 3600, 1, 1],
            ["gpt-5", 0, 60, 1, 1],
            ["gpt-5", 60, 120, 1, 2],
          ],
        );
      } finally {
        onPost = null;
        rejectWith = null;
      }
    }

    // Every request names the client without a version
    assert.deepEqual([...userAgents].sort(), [
      "batch: embercline-client",
      "single: embercline-client",
      "weather: embercline-client",
    ]);

    // scanTranscript rejects non-regular files
    assert.throws(
      () => scanTranscript(tmpRoot, { cursor: null, nowEpoch: nowSec }),
      /not a regular file/i,
    );
    assert.deepEqual(memory.temporary(), []);
  } finally {
    memory.restore();
    globalThis.fetch = realFetch;
    rmSync(diskRoot, { recursive: true, force: true });
  }
});

test("installs, reinstalls, sends, and uninstalls at overridden paths without losing other hooks or a valid state, changing a default install, or evaluating path characters, and links the embercline command only for a default install", async () => {
  const root = mkdtempSync(join(tmpdir(), "embercline-install-test-"));
  const installScript = join(process.cwd(), "client/install.sh");
  const home = join(root, "home");
  // PATH reaches node through a link, first by a relative path and then by an absolute one
  const nodeDir = join(root, "kept/node 'link' $HOME");
  const realNodeDir = dirname(realpathSync(process.execPath));
  const { start, evaluated, close } = shells({
    cwd: root,
    env: {
      PATH: `${relative(root, nodeDir)}:${nodeDir}:${process.env.PATH}`,
      HOME: home,
    },
  });
  const received: { method?: string; url: string; gaps: number[] }[] = [];
  const takeGaps = () => received.splice(0).flatMap((r) => r.gaps);
  const realFetch = globalThis.fetch;
  // Replaces the network, for every request of this test
  globalThis.fetch = async (input, init) => {
    received.push({
      method: init?.method,
      url: String(input),
      gaps: JSON.parse(String(init?.body)).observations.map(
        (o: { gap_seconds: number }) => o.gap_seconds,
      ),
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
    for (const dir of [home, join(other, "state"), nodeDir]) {
      mkdirSync(dir, { recursive: true });
    }
    symlinkSync(process.execPath, join(nodeDir, "node"));
    const otherHooks = { other: { Stop: [{ command: "keep me" }] } };
    // The hooks file is a relative link to a file that is kept elsewhere
    const linkedHooks = join(realpathSync(kept), "linked-hooks.json");
    writeFileSync(linkedHooks, JSON.stringify(otherHooks), "utf8");
    chmodSync(linkedHooks, 0o640);
    symlinkSync("../kept/linked-hooks.json", hooks);
    const assertLinkKept = () => {
      assert.equal(readlinkSync(hooks), "../kept/linked-hooks.json");
      assert.equal(statSync(linkedHooks).mode & 0o777, 0o640);
    };
    const linkedPlace = `${linkedHooks} (symlink ${hooks})`;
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
        .map((e) => ({ path: join(e.parentPath, e.name), entry: e }))
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .map(({ path, entry }) => [
          path,
          entry.isFile()
            ? readFileSync(path, "utf8")
            : entry.isSymbolicLink() && readlinkSync(path),
        ]);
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
      join(home, ".local/bin"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    symlinkSync(
      join(defaultInstallDir, "embercline-hook.mjs"),
      join(home, ".local/bin/embercline"),
    );
    for (const name of ["filter.mjs", "embercline-hook.mjs", "install.sh"]) {
      writeFileSync(join(defaultInstallDir, name), "default");
    }
    writeFileSync(defaultConfig, JSON.stringify({ url: `${origin}/default` }));
    writeFileSync(
      defaultHooks,
      JSON.stringify({ embercline: hookEntry("default hook") }),
    );
    prepareStateFile(join(home, ".local/state/embercline/state.json"), false);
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
    const runShell = start(installScript);
    const firstOutput = await runShell(`${allPaths} ${install} --no-hook`);
    const [checkScript = "", prepareScript = "", removeScript = ""] = evaluated;
    assert.equal(evaluated.length, 3);
    const skippedLine =
      "embercline-install: skipped Stop hook registration (--no-hook)";
    const automatic = "embercline-install: observations are not sent";
    assert.ok(
      firstOutput.includes(`\n${skippedLine}\n${automatic}`),
      firstOutput,
    );
    assert.deepEqual(fileState(hooks), hooksBefore);
    const firstState = readJson(state);
    assert.equal(existsSync(record), false);
    writeFileSync(record, validRecord);
    const output = firstOutput + (await runShell(`${allPaths} ${install}`));
    // Only the first install replaced the invalid state; the second one kept it
    assert.equal(output.match(/recreated state file/g)?.length, 1);
    // The same holds for the record status file, which the first install removed
    assert.equal(output.split(`removed ${record} because`).length, 2);
    assert.equal(readFileSync(record, "utf8"), validRecord);
    assert.deepEqual(readJson(config), {
      url: `${origin}/other`,
    });
    const hookCommand = `${sendPaths} PATH="$PATH":${shQuote(nodeDir)}:${shQuote(realNodeDir)} node ${shQuote(join(installDir, "embercline-hook.mjs"))} --hook`;
    assert.deepEqual(readJson(hooks), {
      ...otherHooks,
      embercline: hookEntry(hookCommand),
    });
    for (const file of [config, state]) {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
    assertLinkKept();
    assert.ok(
      output.includes(`: registered Stop hook in ${linkedPlace}\n`),
      output,
    );
    const { installed_epoch } = readJson(state);
    assert.deepEqual(readJson(state), { ...firstState, installed_epoch });

    // --no-hook removes only a registered embercline.
    // Functions stand in for the commands that place the scripts, which are already installed;
    // the one for dirname names a directory without them, so that they are downloaded.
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
    const danglingHooks = join(noHookDir, "dangling.json");
    symlinkSync("missing/target.json", danglingHooks);
    const plainHooks = join(noHookDir, "plain.json");
    writeFileSync(plainHooks, '{"embercline":{},"other":1}');
    chmodSync(plainHooks, 0o644);
    const emptyBefore = fileState(emptyHooks);
    const registered = readFileSync(hooks);
    // The default directory of this HOME leads to the install, whose command is linked already
    const linkedHome = join(kept, "linked-home");
    const ownLink = join(linkedHome, ".local/bin/embercline");
    const defaultDir = join(linkedHome, ".local/share/embercline");
    for (const dir of [dirname(ownLink), dirname(defaultDir)]) {
      mkdirSync(dir, { recursive: true });
    }
    symlinkSync(installDir, defaultDir);
    symlinkSync(join(defaultDir, "embercline-hook.mjs"), ownLink);
    const atLinkedHome = `HOME=${shQuote(linkedHome)}`;
    // Neither mode needs a directory of node in PATH.
    const noHookRun = `(${allPaths} ${atLinkedHome} PATH=/nonexistent:${shQuote(dirname(ownLink))}; installer --url ${origin}/other/ --no-hook) 2>&1; echo "exit $?"`;
    // --uninstall runs here only up to the removal of files, which rm and rmdir print
    const uninstallRun = `(${allPaths} ${atLinkedHome} AGY_HOOKS_FILE=${shQuote(plainHooks)} PATH=/nonexistent; installer --uninstall) 2>&1; echo "exit $?"`;
    const noHookOutput = await runShell(`${defineInstaller}
mkdir() { :; }; chmod() { :; }; mv() { :; }; awk() { :; }
curl() { for f; do :; done; echo x >"$f"; }
rm() { printf 'rm %s\\n' "$@"; }; rmdir() { printf 'rmdir %s\\n' "$@"; }; dirname() { echo /; }
readlink() { echo ${shQuote(readlinkSync(ownLink))}; }
ln() { echo "ln $*"; }
set +e
${noHookRun}
${uninstallRun}`);
    const [removed = "", uninstalledPlain = "", ...rest] =
      noHookOutput.split(/(?<=^exit \d+\n)/m);
    assert.deepEqual(rest, []);
    assert.ok(
      uninstalledPlain.endsWith(
        `: removed hooks.embercline from ${plainHooks} (if present)\nexit 0\n`,
      ),
      uninstalledPlain,
    );
    // An install keeps its own link and names PATH only if the link is not in it; an uninstall
    // removes the link, but not the directory of the link
    assert.ok(
      removed.includes(
        `: linked the embercline command ${ownLink} to ${installDir}/embercline-hook.mjs\n`,
      ),
      removed,
    );
    assert.doesNotMatch(removed, /^ln |is not in PATH/m);
    assert.ok(uninstalledPlain.includes(`\nrm ${ownLink}\n`), uninstalledPlain);
    assert.ok(
      uninstalledPlain.includes(
        `: removed the embercline command ${ownLink}\n`,
      ),
      uninstalledPlain,
    );
    assert.ok(
      !uninstalledPlain.includes(`rmdir ${dirname(ownLink)}\n`),
      uninstalledPlain,
    );
    // Runs the first script of an install, which checks everything before anything changes
    const runCheck = (
      file: string,
      { noHook = false, path = "/nonexistent", cwd = root } = {},
    ) =>
      runNodeEval(checkScript, cwd, {
        PATH: path,
        EMBERCLINE_CFG_URL: origin,
        EMBERCLINE_CHK_INSTALL_DIR: installDir,
        EMBERCLINE_CHK_CONFIG_FILE: config,
        EMBERCLINE_CHK_STATE_FILE: state,
        EMBERCLINE_CHK_HOOKS_FILE: file,
        EMBERCLINE_CHK_NO_HOOK: noHook ? "1" : "0",
      });
    // The other files without an embercline differ only in the scripts that read them; the one
    // that removes the hook is the same for --uninstall
    for (const file of [missingHooks, emptyHooks, danglingHooks]) {
      const { status, stderr } = await runCheck(file, { noHook: true });
      assert.deepEqual([status, stderr], [0, ""]);
      assert.deepEqual(
        await runNodeEval(removeScript, root, {
          EMBERCLINE_HOOKS_FILE: file,
          EMBERCLINE_REMOVE_FAILURE: "",
        }),
        { status: 0, stdout: "kept\n\n", stderr: "" },
      );
    }
    assert.equal(readlinkSync(danglingHooks), "missing/target.json");
    assert.deepEqual(readJson(plainHooks), { other: 1 });
    assert.equal(statSync(plainHooks).mode & 0o777, 0o644);
    assert.ok(
      removed.includes(
        `\nembercline-install: removed Stop hook from ${linkedPlace} (--no-hook)\n${automatic}`,
      ),
      removed,
    );
    assert.ok(removed.endsWith("\nexit 0\n"), removed);
    assert.deepEqual(readJson(hooks), otherHooks);
    assertLinkKept();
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
    assert.equal(JSON.parse(stoppedStatus.stdout).stop_hook_registered, false);
    assert.equal(existsSync(dirname(missingHooks)), false);
    assert.deepEqual(fileState(emptyHooks), emptyBefore);

    writeFileSync(hooks, registered);

    // A path override that is not absolute stops every mode before anything changes.
    // Run in subshells of one shell to save process starts; nothing listens on port 1.
    // The modes share the check of the four variables, so one variable covers the other modes.
    const refusedUrl = "--url http://127.0.0.1:1";
    const rejected = [
      ["EMBERCLINE_INSTALL_DIR", "lib"],
      ["EMBERCLINE_CONFIG_FILE", "./a"],
      ["EMBERCLINE_STATE_FILE", "../a"],
      ["AGY_HOOKS_FILE", "~/a"],
    ].flatMap(([name, value], i) =>
      [
        refusedUrl,
        ...(i === 0 ? [`${refusedUrl} --no-hook`, "--uninstall"] : []),
      ].map((args) => ({
        run: `if (${allPaths} ${name}='${value}'; installer ${args}) 2>&1 >/dev/null; then echo accepted; fi`,
        error: `embercline-install: ${name} must be an absolute path (starting with /): ${value}\n`,
      })),
    );
    // The install stops with exit 1 without node, or when its first script fails
    const stopped = (setup: string, option = "") =>
      `set +e; (${allPaths}; ${setup}; installer ${refusedUrl} ${option}) 2>&1; echo "exit $?"`;
    const refusal = (problem: string, file: string, hint = "") =>
      `embercline-install: ${problem}: ${file}\nembercline-install: nothing was changed; fix the file and run the install again${hint}\n`;
    const installed = snapshot(root);
    const refusals = await runShell(`${defineInstaller}cd ${shQuote(kept)}
${rejected.map((r) => r.run).join("\n")}
${stopped(`AGY_HOOKS_FILE=${shQuote(invalidHooks)}`, "--no-hook")}
${stopped("unset -f node; PATH=/nonexistent")}`);
    assert.equal(
      refusals,
      `${rejected.map((r) => r.error).join("")}${refusal("hooks file is not valid JSON", invalidHooks)}exit 1
embercline-install: node (>= 22) is required but not found in PATH
exit 1
`,
    );
    // The first script also refuses a hooks file that is not a JSON object and, to register the
    // hook, a link without a target and a PATH that leads to node only by a relative path
    for (const [run, stderr] of [
      [
        () => runCheck(arrayHooks, { noHook: true }),
        refusal("hooks file is not a JSON object", arrayHooks),
      ],
      [
        () => runCheck(danglingHooks),
        refusal(
          "the hooks file is a symbolic link whose target does not exist",
          danglingHooks,
          ", or use --no-hook to install without the Stop hook",
        ),
      ],
      [
        () => runCheck(hooks, { path: basename(nodeDir), cwd: kept }),
        `embercline-install: no absolute directory in PATH contains the node that runs this install: ${realpathSync(process.execPath)}
embercline-install: nothing was changed; add the directory of node to PATH as an absolute path and run the install again, or use --no-hook to install without the Stop hook
`,
      ],
    ] as const) {
      assert.deepEqual(await run(), { status: 1, stdout: "", stderr });
    }
    assert.deepEqual(snapshot(root), installed);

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
        new Function("process", checkScript)({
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

    // Returns the command that an install registers when `execPath` runs it with `path`
    const commandFor = async (execPath: string, path: string) => {
      const realExecPath = process.execPath;
      process.execPath = execPath;
      try {
        const { status, stdout, stderr } = await runCheck(hooks, { path });
        assert.equal(status, 0, stderr);
        return stdout.slice(stdout.lastIndexOf("\n") + 1);
      } finally {
        process.execPath = realExecPath;
      }
    };
    const hookArguments = `node ${shQuote(join(installDir, "embercline-hook.mjs"))} --hook`;
    // A directory that holds the node file itself is added once, however PATH spells it
    for (const path of [realNodeDir, `${realNodeDir}/`]) {
      assert.equal(
        await commandFor(process.execPath, path),
        `PATH="$PATH":${shQuote(realNodeDir)} ${hookArguments}`,
      );
    }

    // The registered command finds node in PATH, then through the link, then at the real file
    const versions = join(realpathSync(kept), "versions");
    const [oldNode, newNode, pathNode, linkedNode] = [
      "old",
      "new",
      "path",
      "link",
    ].map((name) => {
      mkdirSync(join(versions, name), { recursive: true });
      return join(versions, name, "node");
    }) as [string, string, string, string];
    for (const file of [oldNode, newNode, pathNode]) {
      writeFileSync(file, "", { mode: 0o755 });
    }
    symlinkSync(oldNode, linkedNode);
    const linkedCommand = await commandFor(linkedNode, dirname(linkedNode));
    assert.equal(
      linkedCommand,
      `PATH="$PATH":${shQuote(dirname(linkedNode))}:${shQuote(dirname(oldNode))} ${hookArguments}`,
    );
    // Prints the file that the command would run, without starting it
    const foundNode = async (path: string) =>
      (
        await runShell(
          `node() { unset -f node; command -v node; }\nPATH=${shQuote(path)}\n${linkedCommand}`,
        )
      ).trimEnd();
    assert.equal(await foundNode(dirname(pathNode)), pathNode);
    rmSync(linkedNode);
    symlinkSync(newNode, linkedNode);
    const oldDir = dirname(oldNode);
    renameSync(oldDir, `${oldDir}-removed`);
    assert.equal(await foundNode("/nonexistent"), linkedNode);
    renameSync(`${oldDir}-removed`, oldDir);
    rmSync(dirname(linkedNode), { recursive: true });
    assert.equal(await foundNode("/nonexistent"), oldNode);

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
              created_at: new Date((installedAt + offset) * 1000).toISOString(),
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
    const hookCall = await runShell(
      `node() { IFS= read -r input || :; printf '\\0%s' "$PATH" "$EMBERCLINE_CONFIG_FILE" "$EMBERCLINE_STATE_FILE" "$input" "$@"; }
printf %s ${shQuote(hookInput)} | ${hookCommand}`,
    );
    const [
      ,
      hookPath = "",
      hookConfig,
      hookState,
      input = "",
      hookScript = "",
      ...hookArgs
    ] = hookCall.split("\0");
    assert.ok(
      hookPath.endsWith(`${process.env.PATH}:${nodeDir}:${realNodeDir}`),
      hookPath,
    );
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
        gaps: [1],
      },
    ]);

    // A node function prints the paths and arguments that the status command
    // gives it; the installed file then runs with them.
    const statusCall = await runShell(
      `node() { printf '\\0%s' "$EMBERCLINE_CONFIG_FILE" "$EMBERCLINE_STATE_FILE" "$AGY_HOOKS_FILE" "$@"; }
${statusCommand}`,
    );
    const [, configArg, stateArg, hooksArg, script = "", ...statusArgs] =
      statusCall.split("\0");
    assert.equal(script, join(installDir, "embercline-hook.mjs"));
    const statusRun = await runInstalled(statusArgs, {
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

    // Responses from while the hook is not registered are never sent, but the next one is paired
    // with them. Only an install that registers the hook anew changes a valid state.
    const realNow = Date.now;
    const startedAt = Math.floor(realNow() / 1000) - 200;
    for (const [i, hooksText] of [null, JSON.stringify(otherHooks)].entries()) {
      const dir = join(kept, `paused-${i}`);
      const pausedState = join(dir, "state.json");
      const pausedHooks = join(dir, ".gemini/config/hooks.json");
      mkdirSync(dirname(pausedHooks), { recursive: true });
      if (hooksText !== null) {
        writeFileSync(pausedHooks, hooksText);
      }
      const at = async <T>(offset: number, action: () => Promise<T>) => {
        Date.now = () => (startedAt + offset) * 1000;
        try {
          return await action();
        } finally {
          Date.now = realNow;
        }
      };
      const setHook = (offset: number, registers: boolean) =>
        at(offset, async () => {
          const env = {
            EMBERCLINE_CFG_FILE: join(dir, "config.json"),
            EMBERCLINE_CFG_URL: origin,
            EMBERCLINE_CFG_STATE_FILE: pausedState,
            EMBERCLINE_HOOKS_FILE: pausedHooks,
            EMBERCLINE_HOOK_SCRIPT: join(installDir, "embercline-hook.mjs"),
            EMBERCLINE_HOOK_COMMAND: hookCommand,
            EMBERCLINE_NO_HOOK: registers ? "0" : "1",
            EMBERCLINE_REMOVE_FAILURE: "",
          };
          for (const script of registers
            ? [prepareScript]
            : [prepareScript, removeScript]) {
            const { status, stderr } = await runNodeEval(script, root, env);
            assert.deepEqual([status, stderr], [0, ""]);
          }
          return readFileSync(pausedState, "utf8");
        });
      const turns = (id: string, ...offsets: number[]) => {
        const logs = join(
          dir,
          `.gemini/antigravity-cli/brain/${id}/.system_generated/logs`,
        );
        mkdirSync(logs, { recursive: true });
        writeFileSync(
          join(logs, "transcript.jsonl"),
          offsets
            .map(
              (offset, step) =>
                `${JSON.stringify({
                  type: "PLANNER_RESPONSE",
                  step_index: step + 1,
                  created_at: new Date(
                    (startedAt + offset) * 1000,
                  ).toISOString(),
                  model: "gpt-5-high",
                  input_tokens: 2000,
                  cache_read_tokens: 8000,
                })}\n`,
            )
            .join(""),
        );
      };
      const runAt = async (offset: number, args: string[]) => {
        const result = await at(offset, () =>
          runInstalled(args, {
            AGY_HOME_DIR: dir,
            AGY_HOOKS_FILE: pausedHooks,
            EMBERCLINE_CONFIG_FILE: join(dir, "config.json"),
            EMBERCLINE_STATE_FILE: pausedState,
          }),
        );
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const send = async (offset: number, id: string) => {
        takeGaps();
        const file = `.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;
        await runAt(offset, [
          ...["--send", "--transcript", join(dir, file)],
          ...["--url", origin],
        ]);
        return takeGaps();
      };
      const counts = async (offset: number) => {
        const { recent } = JSON.parse(await runAt(offset, ["--status"]));
        return [
          recent.sent_steps,
          recent.pending_observations,
          recent.excluded_steps,
        ];
      };
      const before = "11111111-2222-3333-4444-555555555555";
      const during = "22222222-2222-3333-4444-555555555555";

      await setHook(0, false);
      turns(before, 10, 20);
      await setHook(30, true);
      turns(before, 10, 20, 40);
      assert.deepEqual(await send(41, before), [20]);
      const sentState = readFileSync(pausedState, "utf8");
      assert.equal(await setHook(50, false), sentState);
      assert.equal(await setHook(51, false), sentState);
      turns(before, 10, 20, 40, 60);
      turns(during, 62, 64);
      const resumed = await setHook(70, true);
      assert.notEqual(resumed, sentState);
      assert.equal(await setHook(71, true), resumed);
      const excluded = { first_turn: 2, before_install: 3 };
      assert.deepEqual(await counts(72), [1, 0, excluded]);
      turns(before, 10, 20, 40, 60, 80);
      turns(during, 62, 64, 84);
      assert.deepEqual((await send(85, before)).sort(), [20, 20]);
      assert.deepEqual(await counts(86), [3, 0, excluded]);
    }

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
    // The installed copy is the script of its own shell, as in the printed command
    const uninstalled = await start(join(installDir, "install.sh"))(
      uninstallCommand,
    );
    assert.ok(
      uninstalled.endsWith(
        `: removed hooks.embercline from ${linkedPlace} (if present)\n`,
      ),
      uninstalled,
    );
    assert.deepEqual(readJson(hooks), otherHooks);
    assertLinkKept();
    // Installed files, config, and state are gone; nothing was created by the characters in the path
    assert.deepEqual(readdirSync(other), ["hooks.json"]);
    assert.deepEqual(readdirSync(root).sort(), [
      "home",
      "kept",
      "other 'place'",
    ]);
    assert.deepEqual(snapshot(home), homeBefore);

    // A default install links the embercline command
    const named = join(kept, "named");
    const link = join(named, ".local/bin/embercline");
    const linked = join(named, ".local/share/embercline/embercline-hook.mjs");
    const namedHooks = join(named, ".gemini/config/hooks.json");
    mkdirSync(named);
    const atNamed = `HOME=${shQuote(named)}; `;
    const text = await runShell(`${atNamed}sh ${installer} --url ${origin}`);
    assert.equal(readlinkSync(link), linked);
    assert.ok(
      text.endsWith("to check delivery after a turn: embercline --status\n"),
      text,
    );
    assert.ok(text.includes(`${dirname(link)} is not in PATH`), text);
    assert.deepEqual(readJson(namedHooks), {
      embercline: hookEntry(
        `PATH="$PATH":${shQuote(nodeDir)}:${shQuote(realNodeDir)} node ${shQuote(linked)} --hook`,
      ),
    });

    // The command gives the same results as the file that it leads to
    globalThis.fetch = async (input) => Response.json({ url: String(input) });
    const linkedHook = await import(pathToFileURL(linked).href);
    const now = String(Math.floor(Date.now() / 1000));
    for (const args of [
      ["--version"],
      ["--status"],
      ["--dry-run", "--now-epoch", now],
      [],
    ]) {
      const env = { PATH: process.env.PATH, HOME: named };
      const byName = await runEntry(link, args, env);
      assert.equal(byName.status, 0, byName.stderr);
      assert.notEqual(byName.stdout, "");
      const direct = () => linkedHook.runMain(args);
      assert.deepEqual(byName, await asNode(args, env, assert.fail, direct));
    }

    // Anything else in the place of the link stops the install before a change. One install shows
    // that; its check, called on its own, covers the other places and accepts the own link.
    const places = ["own", "dangling", "elsewhere"].map((name) =>
      join(kept, `place-${name}`),
    );
    for (const [i, target] of [linked, "missing", installScript].entries()) {
      symlinkSync(target, places[i] ?? assert.fail());
    }
    rmSync(link);
    writeFileSync(link, "mine");
    const before = snapshot(named);
    const installerText = readFileSync(installScript, "utf8");
    const installerFunctions = words(
      "resolve_dir command_link_exists is_own_command_link check_command_link",
    ).map(
      (name) =>
        installerText.match(
          new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"),
        )?.[0] ?? assert.fail(name),
    );
    const placeRefusal = (problem: string, place: string) =>
      `embercline-install: ${problem} is in the place of the embercline command: ${place}
embercline-install: nothing was changed; move or remove it and run the install again, or set EMBERCLINE_INSTALL_DIR to another directory to install without the embercline command
exit 1
`;
    assert.equal(
      await runShell(`${atNamed}set +e
(sh ${installer} --url ${origin}/new --no-hook) 2>&1; echo "exit $?"
${installerFunctions.join("\n")}
INSTALL_DIR=${shQuote(dirname(linked))}
for COMMAND_LINK in ${places.map(shQuote).join(" ")}; do
  (check_command_link) 2>&1; echo "exit $?"
done`),
      [
        placeRefusal("another file", link),
        "exit 0\n",
        placeRefusal(
          "a symbolic link whose target does not exist",
          places[1] ?? "",
        ),
        placeRefusal("a symbolic link to another place", places[2] ?? ""),
      ].join(""),
    );
    assert.deepEqual(snapshot(named), before);

    // The installed copy keeps that file and removes the rest. The function for dirname puts $0
    // in the directory of the copy.
    const files = () =>
      snapshot(named).filter(([, content]) => content !== false);
    const keptOutput = await runShell(`${atNamed}dirname() {
  if [ "$2" = "$0" ]; then echo "$HOME/.local/share/embercline"; else answer_files dirname "$@"; fi
}
sh ${shQuote(join(dirname(linked), "install.sh"))} --uninstall`);
    assert.ok(keptOutput.includes(`: kept ${link} because `), keptOutput);
    assert.deepEqual(files(), [
      [namedHooks, "{}\n"],
      [link, "mine"],
    ]);
  } finally {
    await close();
    globalThis.fetch = realFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

await runTests();
