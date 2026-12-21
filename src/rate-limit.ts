import type { RateLimitExceededBody } from "./types.ts";

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const POST_OBSERVATIONS_LIMIT = 60;
export const GET_WEATHER_LIMIT = 120;
export const MAX_RATE_LIMIT_ENTRIES = 4096;

interface RateLimitBucket {
  windowStartMs: number;
  count: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface ClientRateLimiterOptions {
  windowMs?: number;
  maxEntries?: number;
  salt?: string;
}

function generateIsolateSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function validatePositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export class ClientRateLimiter {
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private salt: string | null;
  private readonly entries = new Map<string, RateLimitBucket>();

  constructor(options?: ClientRateLimiterOptions) {
    this.windowMs = validatePositiveInt(
      options?.windowMs ?? RATE_LIMIT_WINDOW_MS,
      "windowMs",
    );
    this.maxEntries = validatePositiveInt(
      options?.maxEntries ?? MAX_RATE_LIMIT_ENTRIES,
      "maxEntries",
    );
    this.salt = options?.salt ?? null;
  }

  get size(): number {
    return this.entries.size;
  }

  reset(): void {
    this.entries.clear();
  }

  private getSalt(): string {
    if (this.salt === null) {
      this.salt = generateIsolateSalt();
    }
    return this.salt;
  }

  private async hashKey(scope: string, rawClientKey: string): Promise<string> {
    const salt = this.getSalt();
    const encoded = new TextEncoder().encode(
      `${salt}:${scope}:${rawClientKey}`,
    );
    const digest = await crypto.subtle.digest("SHA-256", encoded);
    const bytes = new Uint8Array(digest);
    let hex = "";
    for (let i = 0; i < 16; i += 1) {
      hex += (bytes[i] as number).toString(16).padStart(2, "0");
    }
    return `${scope}:${hex}`;
  }

  private pruneIfNeeded(nowMs: number): void {
    if (this.entries.size < this.maxEntries) {
      return;
    }
    for (const [key, bucket] of this.entries) {
      if (nowMs - bucket.windowStartMs >= this.windowMs) {
        this.entries.delete(key);
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }
  }

  async check(
    scope: string,
    rawClientKey: string,
    limit: number,
    nowMs: number,
  ): Promise<RateLimitResult> {
    const hashedKey = await this.hashKey(scope, rawClientKey);
    const existing = this.entries.get(hashedKey);

    if (existing && nowMs - existing.windowStartMs < this.windowMs) {
      if (existing.count >= limit) {
        const remainingMs = existing.windowStartMs + this.windowMs - nowMs;
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
        };
      }
      existing.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing) {
      this.entries.delete(hashedKey);
    }
    this.pruneIfNeeded(nowMs);
    this.entries.set(hashedKey, { windowStartMs: nowMs, count: 1 });
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  return cfIp && cfIp.length > 0 ? cfIp : "local";
}

export function buildRateLimitResponse(retryAfterSeconds: number): Response {
  const body: RateLimitExceededBody = {
    error: "rate_limit_exceeded",
    message: "Too many requests. Please retry later.",
    retry_after_seconds: retryAfterSeconds,
  };
  return new Response(JSON.stringify(body), {
    status: 429,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Retry-After": String(retryAfterSeconds),
      "Cache-Control": "no-store",
    },
  });
}

export const defaultRateLimiter = new ClientRateLimiter();

export function resetDefaultRateLimiter(): void {
  defaultRateLimiter.reset();
}
