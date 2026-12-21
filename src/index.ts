import {
  checkEdgeCircuitBreaker,
  getDefaultEdgeCache,
  recordEdgeCircuitTrip,
} from "./circuit-breaker.ts";
import {
  ValidationError,
  validateObservationRequestBody,
  validateWeatherQueryFromSearchParams,
} from "./normalize.ts";
import {
  buildRateLimitResponse,
  type ClientRateLimiter,
  defaultRateLimiter,
  extractClientIp,
  GET_WEATHER_LIMIT,
  POST_OBSERVATIONS_LIMIT,
} from "./rate-limit.ts";
import {
  buildWeatherSnapshot,
  type InternalRingPayload,
  isValidInternalRingPayload,
  parseMinSeriesSamples,
} from "./ring-aggregator.ts";
import type { ApiErrorBody, Env } from "./types.ts";

export type { Env } from "./types.ts";
export { EmberclineWeatherDO } from "./weather-do.ts";

const GLOBAL_DO_NAME = "global";
export const MAX_POST_BODY_BYTES = 4096;
export const WEATHER_EDGE_CACHE_TTL_SECONDS = 20;
export const RING_EDGE_CACHE_URL =
  "https://embercline.internal/__edge_cache/ring_slots_v1";

interface RequestWithCf extends Request {
  cf?: {
    continent?: string;
  };
}

export interface WorkerHandlerOptions {
  now?: () => number;
  getCache?: () => Cache | undefined;
  rateLimiter?: ClientRateLimiter;
}

function withApiCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  if (headers.has("Retry-After")) {
    headers.set("Access-Control-Expose-Headers", "Retry-After");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function buildOptionsResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Accept",
      "Access-Control-Max-Age": "86400",
    },
  });
}

function jsonError(status: number, error: string, message: string): Response {
  const body: ApiErrorBody = { error, message };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function requireWeatherDoStub(env: Env): DurableObjectStub {
  if (!env.WEATHER_DO) {
    throw new Error("WEATHER_DO binding is not configured");
  }
  const id = env.WEATHER_DO.idFromName(GLOBAL_DO_NAME);
  return env.WEATHER_DO.get(id);
}

async function readBoundedBodyText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return { ok: false };
    }
  }

  if (!request.body) {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      return { ok: false };
    }
    return { ok: true, text: new TextDecoder().decode(buf) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          return { ok: false };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

async function handleDoCircuitTripIfNeeded(
  doResponse: Response,
  nowMs: number,
  cache: Cache | undefined,
): Promise<Response> {
  if (doResponse.status !== 503) {
    return doResponse;
  }
  const cloned = doResponse.clone();
  try {
    const body = (await cloned.json()) as {
      tripped?: unknown;
      tripped_until?: unknown;
    };
    if (body.tripped === true && typeof body.tripped_until === "string") {
      const trippedUntilMs = Date.parse(body.tripped_until);
      if (Number.isFinite(trippedUntilMs)) {
        await recordEdgeCircuitTrip(trippedUntilMs, nowMs, cache);
      }
    }
  } catch {
    // Pass through original 503 response if body is not JSON.
  }
  return doResponse;
}

async function loadRingPayloadWithEdgeCache(
  env: Env,
  nowMs: number,
  cache: Cache | undefined,
  ctx?: ExecutionContext,
): Promise<
  { ok: true; payload: InternalRingPayload } | { ok: false; response: Response }
> {
  const ringCacheRequest = new Request(RING_EDGE_CACHE_URL, { method: "GET" });
  if (cache) {
    const cached = await cache.match(ringCacheRequest);
    if (cached) {
      let parsed: unknown;
      let parseFailed = false;
      try {
        parsed = await cached.json();
      } catch {
        parseFailed = true;
      }
      if (!parseFailed && isValidInternalRingPayload(parsed)) {
        return { ok: true, payload: parsed };
      }
      await cache.delete(ringCacheRequest);
    }
  }

  const stub = requireWeatherDoStub(env);
  const doResponse = await stub.fetch("https://do.internal/internal/ring", {
    method: "GET",
  });

  const checked = await handleDoCircuitTripIfNeeded(doResponse, nowMs, cache);
  if (checked.status !== 200) {
    return { ok: false, response: checked };
  }

  const ringText = await checked.text();
  let parsedRing: unknown;
  try {
    parsedRing = JSON.parse(ringText);
  } catch {
    throw new Error("Invalid JSON returned from DO /internal/ring");
  }
  if (!isValidInternalRingPayload(parsedRing)) {
    throw new Error("Invalid ring payload returned from DO /internal/ring");
  }

  if (cache) {
    const cacheableResponse = new Response(ringText, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${WEATHER_EDGE_CACHE_TTL_SECONDS}, s-maxage=${WEATHER_EDGE_CACHE_TTL_SECONDS}`,
      },
    });
    const putPromise = cache.put(ringCacheRequest, cacheableResponse);
    if (ctx) {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  return { ok: true, payload: parsedRing };
}

async function handlePostObservation(
  request: RequestWithCf,
  env: Env,
  nowMs: number,
  cache: Cache | undefined,
  rateLimiter: ClientRateLimiter,
): Promise<Response> {
  const blocked = await checkEdgeCircuitBreaker(nowMs, cache);
  if (blocked) {
    return blocked;
  }

  const bodyRead = await readBoundedBodyText(request, MAX_POST_BODY_BYTES);
  if (!bodyRead.ok) {
    return jsonError(
      413,
      "payload_too_large",
      `Request body must not exceed ${MAX_POST_BODY_BYTES} bytes`,
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyRead.text);
  } catch {
    return jsonError(400, "invalid_request", "Request body must be valid JSON");
  }

  const { observation, query } = validateObservationRequestBody(
    parsedBody,
    request.cf?.continent,
  );

  const clientIp = extractClientIp(request);
  const limitCheck = await rateLimiter.check(
    "post:observations",
    clientIp,
    POST_OBSERVATIONS_LIMIT,
    nowMs,
  );
  if (!limitCheck.allowed) {
    return buildRateLimitResponse(limitCheck.retryAfterSeconds);
  }

  const stub = requireWeatherDoStub(env);
  const doResponse = await stub.fetch("https://do.internal/observe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ observation, query }),
  });

  const checked = await handleDoCircuitTripIfNeeded(doResponse, nowMs, cache);
  if (checked.status === 503) {
    return checked;
  }

  const responseText = await checked.text();
  return new Response(responseText, {
    status: checked.status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function handleGetWeather(
  request: Request,
  url: URL,
  env: Env,
  nowMs: number,
  cache: Cache | undefined,
  rateLimiter: ClientRateLimiter,
  ctx?: ExecutionContext,
): Promise<Response> {
  const blocked = await checkEdgeCircuitBreaker(nowMs, cache);
  if (blocked) {
    return blocked;
  }

  const query = validateWeatherQueryFromSearchParams(url.searchParams);

  const clientIp = extractClientIp(request);
  const limitCheck = await rateLimiter.check(
    "get:weather",
    clientIp,
    GET_WEATHER_LIMIT,
    nowMs,
  );
  if (!limitCheck.allowed) {
    return buildRateLimitResponse(limitCheck.retryAfterSeconds);
  }

  const minSeriesSamples = parseMinSeriesSamples(
    env.EMBERCLINE_MIN_SERIES_SAMPLES,
  );

  const ringResult = await loadRingPayloadWithEdgeCache(env, nowMs, cache, ctx);
  if (!ringResult.ok) {
    return ringResult.response;
  }

  const snapshot = buildWeatherSnapshot(
    ringResult.payload.slots,
    query,
    ringResult.payload.generated_at_ms,
    { minSeriesSamples },
  );

  return new Response(JSON.stringify(snapshot), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${WEATHER_EDGE_CACHE_TTL_SECONDS}, s-maxage=${WEATHER_EDGE_CACHE_TTL_SECONDS}`,
    },
  });
}

export function createWorkerHandler(options?: WorkerHandlerOptions) {
  const now = options?.now ?? Date.now;
  const getCache = options?.getCache ?? getDefaultEdgeCache;
  const rateLimiter = options?.rateLimiter ?? defaultRateLimiter;

  return {
    async fetch(
      request: Request,
      env: Env,
      ctx?: ExecutionContext,
    ): Promise<Response> {
      try {
        const url = new URL(request.url);

        if (url.pathname === "/api/v1/health") {
          if (request.method === "OPTIONS") {
            return buildOptionsResponse();
          }
          if (request.method !== "GET") {
            return withApiCors(
              jsonError(
                405,
                "method_not_allowed",
                "GET is required for /api/v1/health",
              ),
            );
          }
          return withApiCors(
            Response.json({ ok: true, service: "embercline" }),
          );
        }

        if (url.pathname === "/api/v1/observations") {
          if (request.method === "OPTIONS") {
            return buildOptionsResponse();
          }
          if (request.method !== "POST") {
            return withApiCors(
              jsonError(
                405,
                "method_not_allowed",
                "POST is required for /api/v1/observations",
              ),
            );
          }
          try {
            return withApiCors(
              await handlePostObservation(
                request as RequestWithCf,
                env,
                now(),
                getCache(),
                rateLimiter,
              ),
            );
          } catch (err) {
            if (err instanceof ValidationError) {
              return withApiCors(jsonError(err.status, err.code, err.message));
            }
            throw err;
          }
        }

        if (url.pathname === "/api/v1/weather") {
          if (request.method === "OPTIONS") {
            return buildOptionsResponse();
          }
          if (request.method !== "GET") {
            return withApiCors(
              jsonError(
                405,
                "method_not_allowed",
                "GET is required for /api/v1/weather",
              ),
            );
          }
          try {
            return withApiCors(
              await handleGetWeather(
                request,
                url,
                env,
                now(),
                getCache(),
                rateLimiter,
                ctx,
              ),
            );
          } catch (err) {
            if (err instanceof ValidationError) {
              return withApiCors(jsonError(err.status, err.code, err.message));
            }
            throw err;
          }
        }

        if (url.pathname.startsWith("/api/v1/")) {
          return withApiCors(
            jsonError(404, "not_found", "Unknown API endpoint"),
          );
        }

        if (url.pathname.startsWith("/api/")) {
          return jsonError(404, "not_found", "Unknown API endpoint");
        }

        if (env.ASSETS) {
          return env.ASSETS.fetch(request);
        }

        return jsonError(404, "not_found", "Not Found");
      } catch {
        return withApiCors(
          jsonError(500, "internal_error", "Internal server error"),
        );
      }
    },
  };
}

export default createWorkerHandler();
