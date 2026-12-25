import packageJson from "../package.json" with { type: "json" };
import {
  checkEdgeCircuitBreaker,
  getDefaultEdgeCache,
  recordEdgeCircuitTrip,
} from "./circuit-breaker.ts";
import {
  ObservationsError,
  resolveCoarseRegion,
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
  InvalidClientIpError,
  POST_OBSERVATIONS_LIMIT,
} from "./rate-limit.ts";
import {
  buildObservationResponse,
  buildWeatherSnapshot,
  type InternalRingPayload,
  isValidInternalRingPayload,
  parseMinSeriesSamples,
} from "./ring-aggregator.ts";
import type {
  ApiErrorBody,
  CoarseRegion,
  Env,
  InvalidObservationsBody,
} from "./types.ts";

const GLOBAL_DO_NAME = "global";
/** Names the version of the client files that this deployment serves. */
export const CLIENT_VERSION_HEADER = "X-Embercline-Client-Version";
export const MAX_POST_BODY_BYTES = 16384;
export const WEATHER_EDGE_CACHE_TTL_SECONDS = 20;
export const RING_EDGE_CACHE_URL =
  "https://embercline.internal/__edge_cache/ring_slots_v1";

const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  [
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  ],
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "no-referrer"],
];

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

function callerRegionOf(request: Request): CoarseRegion {
  return resolveCoarseRegion((request as RequestWithCf).cf?.continent);
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of SECURITY_HEADERS) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function withReadCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set(
    "Access-Control-Expose-Headers",
    headers.has("Retry-After")
      ? `Retry-After, ${CLIENT_VERSION_HEADER}`
      : CLIENT_VERSION_HEADER,
  );
  for (const [key, value] of SECURITY_HEADERS) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isReadMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

/**
 * The single exit of every /api/ response: adds the client version. HEAD keeps status and
 * headers, and drops the body.
 */
function finalizeApiResponse(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set(CLIENT_VERSION_HEADER, packageJson.version);
  return new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function buildOptionsResponse(): Response {
  return withSecurityHeaders(
    new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept",
        "Access-Control-Max-Age": "86400",
      },
    }),
  );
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

/** The 400 of POST /api/v1/observations. */
function invalidObservationsResponse(
  err: ValidationError | InvalidClientIpError,
): Response {
  const body: InvalidObservationsBody = {
    error: err.code,
    message: err.message,
    errors: err instanceof ObservationsError ? err.errors : [],
  };
  return observationResponse(JSON.stringify(body), err.status);
}

function observationResponse(body: string, status: number): Response {
  return new Response(body, {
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

  if (doResponse.status !== 200) {
    return { ok: false, response: doResponse };
  }

  const ringText = await doResponse.text();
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

function isJsonContentType(request: Request): boolean {
  const raw = request.headers.get("Content-Type");
  if (raw === null) {
    return false;
  }
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function isDisallowedBrowserPost(request: Request): boolean {
  if (request.headers.has("Origin")) {
    return true;
  }
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite !== null) {
    const normalized = secFetchSite.trim().toLowerCase();
    if (normalized !== "same-origin" && normalized !== "none") {
      return true;
    }
  }
  return false;
}

async function handlePostObservation(
  request: Request,
  callerRegion: CoarseRegion,
  env: Env,
  nowMs: number,
  cache: Cache | undefined,
  rateLimiter: ClientRateLimiter,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (isDisallowedBrowserPost(request)) {
    return jsonError(
      403,
      "forbidden",
      "Cross-origin or cross-site browser POST requests are not allowed",
    );
  }

  if (!isJsonContentType(request)) {
    return jsonError(
      415,
      "unsupported_media_type",
      "Content-Type must be application/json",
    );
  }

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
    throw new ValidationError("Request body must be valid JSON");
  }

  const clientIp = extractClientIp(request);
  const { observations, query, dryRun } = validateObservationRequestBody(
    parsedBody,
    callerRegion,
  );

  const limitCheck = await rateLimiter.check(
    "post:observations",
    clientIp,
    POST_OBSERVATIONS_LIMIT,
    nowMs,
  );
  if (!limitCheck.allowed) {
    return buildRateLimitResponse(limitCheck.retryAfterSeconds);
  }

  if (dryRun) {
    const responseBody = buildObservationResponse(observations, false);
    if (query !== null) {
      const minSeriesSamples = parseMinSeriesSamples(
        env.EMBERCLINE_MIN_SERIES_SAMPLES,
      );
      const ringResult = await loadRingPayloadWithEdgeCache(env, cache, ctx);
      if (!ringResult.ok) {
        return observationResponse(
          await ringResult.response.text(),
          ringResult.response.status,
        );
      }
      responseBody.snapshot = buildWeatherSnapshot(
        ringResult.payload.slots,
        query,
        callerRegion,
        ringResult.payload.generated_at_ms,
        { minSeriesSamples },
      );
    }
    return observationResponse(JSON.stringify(responseBody), 200);
  }

  const stub = requireWeatherDoStub(env);
  const doResponse = await stub.fetch("https://do.internal/observe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      observations,
      query,
      caller_region: callerRegion,
      source: clientIp,
    }),
  });

  const checked = await handleDoCircuitTripIfNeeded(doResponse, nowMs, cache);
  if (checked.status === 503 || checked.status === 429) {
    return checked;
  }

  return observationResponse(await checked.text(), checked.status);
}

async function handleGetWeather(
  request: Request,
  url: URL,
  callerRegion: CoarseRegion,
  env: Env,
  nowMs: number,
  cache: Cache | undefined,
  rateLimiter: ClientRateLimiter,
  ctx?: ExecutionContext,
): Promise<Response> {
  const query = validateWeatherQueryFromSearchParams(
    url.searchParams,
    callerRegion,
  );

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

  const ringResult = await loadRingPayloadWithEdgeCache(env, cache, ctx);
  if (!ringResult.ok) {
    return ringResult.response;
  }

  const snapshot = buildWeatherSnapshot(
    ringResult.payload.slots,
    query,
    callerRegion,
    ringResult.payload.generated_at_ms,
    { minSeriesSamples },
  );

  return new Response(JSON.stringify(snapshot), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `private, max-age=${WEATHER_EDGE_CACHE_TTL_SECONDS}`,
    },
  });
}

export function createWorkerHandler(options?: WorkerHandlerOptions) {
  const now = options?.now ?? Date.now;
  const getCache = options?.getCache ?? getDefaultEdgeCache;
  const rateLimiter = options?.rateLimiter ?? defaultRateLimiter;

  async function route(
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
        if (!isReadMethod(request.method)) {
          return withReadCors(
            jsonError(
              405,
              "method_not_allowed",
              "GET is required for /api/v1/health",
            ),
          );
        }
        return withReadCors(Response.json({ ok: true, service: "embercline" }));
      }

      if (url.pathname === "/api/v1/observations") {
        if (request.method === "OPTIONS") {
          return buildOptionsResponse();
        }
        if (request.method !== "POST") {
          return withReadCors(
            jsonError(
              405,
              "method_not_allowed",
              "POST is required for /api/v1/observations",
            ),
          );
        }
        try {
          return withSecurityHeaders(
            await handlePostObservation(
              request,
              callerRegionOf(request),
              env,
              now(),
              getCache(),
              rateLimiter,
              ctx,
            ),
          );
        } catch (err) {
          if (
            err instanceof ValidationError ||
            err instanceof InvalidClientIpError
          ) {
            return withSecurityHeaders(invalidObservationsResponse(err));
          }
          throw err;
        }
      }

      if (url.pathname === "/api/v1/weather") {
        if (request.method === "OPTIONS") {
          return buildOptionsResponse();
        }
        if (!isReadMethod(request.method)) {
          return withReadCors(
            jsonError(
              405,
              "method_not_allowed",
              "GET is required for /api/v1/weather",
            ),
          );
        }
        try {
          return withReadCors(
            await handleGetWeather(
              request,
              url,
              callerRegionOf(request),
              env,
              now(),
              getCache(),
              rateLimiter,
              ctx,
            ),
          );
        } catch (err) {
          if (
            err instanceof ValidationError ||
            err instanceof InvalidClientIpError
          ) {
            return withReadCors(jsonError(err.status, err.code, err.message));
          }
          throw err;
        }
      }

      if (url.pathname.startsWith("/api/v1/")) {
        return withReadCors(
          jsonError(404, "not_found", "Unknown API endpoint"),
        );
      }

      if (url.pathname.startsWith("/api/")) {
        return withSecurityHeaders(
          jsonError(404, "not_found", "Unknown API endpoint"),
        );
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return withSecurityHeaders(jsonError(404, "not_found", "Not Found"));
    } catch {
      let isPostObservations = false;
      try {
        isPostObservations =
          request.method === "POST" &&
          new URL(request.url).pathname === "/api/v1/observations";
      } catch {
        // ignore invalid URL
      }
      const errRes = jsonError(500, "internal_error", "Internal server error");
      return isPostObservations
        ? withSecurityHeaders(errRes)
        : withReadCors(errRes);
    }
  }

  return {
    async fetch(
      request: Request,
      env: Env,
      ctx?: ExecutionContext,
    ): Promise<Response> {
      const response = await route(request, env, ctx);
      return new URL(request.url).pathname.startsWith("/api/")
        ? finalizeApiResponse(request, response)
        : response;
    },
  };
}
