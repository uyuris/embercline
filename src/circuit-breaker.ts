import type { CircuitBreakerOpenBody } from "./types.ts";

const SENTINEL_CACHE_URL =
  "https://embercline.internal/__circuit_breaker_sentinel";

let isolateTrippedUntilMs = 0;

export function getDefaultEdgeCache(): Cache | undefined {
  if (typeof caches !== "undefined" && "default" in caches) {
    return (caches as unknown as { default: Cache }).default;
  }
  return undefined;
}

export function resetEdgeCircuitBreakerMemory(): void {
  isolateTrippedUntilMs = 0;
}

export function buildCircuitBreakerResponse(
  trippedUntilMs: number,
  nowMs: number,
): Response {
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((trippedUntilMs - nowMs) / 1000),
  );
  const body: CircuitBreakerOpenBody = {
    error: "circuit_breaker_open",
    tripped: true,
    tripped_until: new Date(trippedUntilMs).toISOString(),
    retry_after_seconds: retryAfterSeconds,
  };
  return new Response(JSON.stringify(body), {
    status: 503,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Retry-After": String(retryAfterSeconds),
      "Cache-Control": "no-store",
    },
  });
}

export async function checkEdgeCircuitBreaker(
  nowMs: number,
  cache: Cache | undefined = getDefaultEdgeCache(),
): Promise<Response | null> {
  if (isolateTrippedUntilMs > nowMs) {
    return buildCircuitBreakerResponse(isolateTrippedUntilMs, nowMs);
  }

  if (cache) {
    const sentinel = await cache.match(new Request(SENTINEL_CACHE_URL));
    if (sentinel) {
      const payload = (await sentinel.json()) as {
        tripped_until_ms?: unknown;
      };
      if (
        typeof payload.tripped_until_ms === "number" &&
        Number.isFinite(payload.tripped_until_ms) &&
        payload.tripped_until_ms > nowMs
      ) {
        isolateTrippedUntilMs = payload.tripped_until_ms;
        return buildCircuitBreakerResponse(payload.tripped_until_ms, nowMs);
      }
    }
  }

  return null;
}

export async function recordEdgeCircuitTrip(
  trippedUntilMs: number,
  nowMs: number,
  cache: Cache | undefined = getDefaultEdgeCache(),
): Promise<void> {
  if (!Number.isFinite(trippedUntilMs) || trippedUntilMs <= nowMs) {
    return;
  }
  if (trippedUntilMs > isolateTrippedUntilMs) {
    isolateTrippedUntilMs = trippedUntilMs;
  }

  if (cache) {
    const ttlSeconds = Math.max(1, Math.ceil((trippedUntilMs - nowMs) / 1000));
    const sentinelResponse = new Response(
      JSON.stringify({ tripped_until_ms: trippedUntilMs }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${ttlSeconds}`,
        },
      },
    );
    await cache.put(new Request(SENTINEL_CACHE_URL), sentinelResponse);
  }
}
