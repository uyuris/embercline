import {
  checkEdgeCircuitBreaker,
  getDefaultEdgeCache,
  recordEdgeCircuitTrip,
} from "./circuit-breaker.ts";
import {
  ValidationError,
  validateObservationInput,
  validateWeatherQueryFromJson,
  validateWeatherQueryFromSearchParams,
} from "./normalize.ts";
import type { ApiErrorBody, Env, WeatherQuery } from "./types.ts";

export type { Env } from "./types.ts";
export { EmberclineWeatherDO } from "./weather-do.ts";

const GLOBAL_DO_NAME = "global";
const WEATHER_EDGE_CACHE_TTL_SECONDS = 20;

interface RequestWithCf extends Request {
  cf?: {
    continent?: string;
  };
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

function buildCanonicalWeatherCacheRequest(
  origin: string,
  query: WeatherQuery,
): Request {
  const params = new URLSearchParams();
  params.set("resolution", String(query.resolution_minutes));
  params.set("window", String(query.window_minutes));
  if (query.model !== undefined) {
    params.set("model", query.model);
  }
  if (query.region !== undefined) {
    params.set("region", query.region);
  }
  if (query.route !== undefined) {
    params.set("route", query.route);
  }
  return new Request(`${origin}/api/v1/weather?${params.toString()}`, {
    method: "GET",
  });
}

function requireWeatherDoStub(env: Env): DurableObjectStub {
  if (!env.WEATHER_DO) {
    throw new Error("WEATHER_DO binding is not configured");
  }
  const id = env.WEATHER_DO.idFromName(GLOBAL_DO_NAME);
  return env.WEATHER_DO.get(id);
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

async function handlePostObservation(
  request: RequestWithCf,
  env: Env,
  nowMs: number,
  cache: Cache | undefined,
): Promise<Response> {
  const blocked = await checkEdgeCircuitBreaker(nowMs, cache);
  if (blocked) {
    return blocked;
  }

  let parsedBody: unknown;
  try {
    parsedBody = await request.json();
  } catch {
    return jsonError(400, "invalid_request", "Request body must be valid JSON");
  }

  if (
    parsedBody === null ||
    typeof parsedBody !== "object" ||
    Array.isArray(parsedBody)
  ) {
    return jsonError(
      400,
      "invalid_request",
      "Request body must be a JSON object",
    );
  }

  const bodyObj = parsedBody as Record<string, unknown>;
  const observation = validateObservationInput(
    bodyObj.observation,
    request.cf?.continent,
  );
  const query = validateWeatherQueryFromJson(bodyObj.query);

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
  url: URL,
  env: Env,
  nowMs: number,
  cache: Cache | undefined,
  ctx?: ExecutionContext,
): Promise<Response> {
  const query = validateWeatherQueryFromSearchParams(url.searchParams);

  const blocked = await checkEdgeCircuitBreaker(nowMs, cache);
  if (blocked) {
    return blocked;
  }

  const cacheRequest = buildCanonicalWeatherCacheRequest(url.origin, query);
  if (cache) {
    const cached = await cache.match(cacheRequest);
    if (cached) {
      return cached;
    }
  }

  const stub = requireWeatherDoStub(env);
  const doResponse = await stub.fetch("https://do.internal/weather", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });

  const checked = await handleDoCircuitTripIfNeeded(doResponse, nowMs, cache);
  if (checked.status !== 200) {
    return checked;
  }

  const responseText = await checked.text();
  const edgeResponse = new Response(responseText, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${WEATHER_EDGE_CACHE_TTL_SECONDS}, s-maxage=${WEATHER_EDGE_CACHE_TTL_SECONDS}`,
    },
  });

  if (cache) {
    const putPromise = cache.put(cacheRequest, edgeResponse.clone());
    if (ctx) {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  return edgeResponse;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx?: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/v1/health") {
      if (request.method !== "GET") {
        return jsonError(
          405,
          "method_not_allowed",
          "GET is required for /api/v1/health",
        );
      }
      return Response.json({ ok: true, service: "embercline" });
    }

    if (url.pathname === "/api/v1/observations") {
      if (request.method !== "POST") {
        return jsonError(
          405,
          "method_not_allowed",
          "POST is required for /api/v1/observations",
        );
      }
      try {
        return await handlePostObservation(
          request as RequestWithCf,
          env,
          Date.now(),
          getDefaultEdgeCache(),
        );
      } catch (err) {
        if (err instanceof ValidationError) {
          return jsonError(err.status, err.code, err.message);
        }
        throw err;
      }
    }

    if (url.pathname === "/api/v1/weather") {
      if (request.method !== "GET") {
        return jsonError(
          405,
          "method_not_allowed",
          "GET is required for /api/v1/weather",
        );
      }
      try {
        return await handleGetWeather(
          url,
          env,
          Date.now(),
          getDefaultEdgeCache(),
          ctx,
        );
      } catch (err) {
        if (err instanceof ValidationError) {
          return jsonError(err.status, err.code, err.message);
        }
        throw err;
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return jsonError(404, "not_found", "Unknown API endpoint");
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return jsonError(404, "not_found", "Not Found");
  },
};
