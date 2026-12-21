import type { RateLimitExceededBody } from "./types.ts";

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const POST_OBSERVATIONS_LIMIT = 40;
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

const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;
const DEC_OCTET_RE = /^\d{1,3}$/;

function parseIpv4Octets(raw: string): [number, number, number, number] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!DEC_OCTET_RE.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    octets.push(n);
  }
  return [
    octets[0] as number,
    octets[1] as number,
    octets[2] as number,
    octets[3] as number,
  ];
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw;
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }

  let ipv4Tail: [number, number] | null = null;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(addr.slice(lastColon + 1));
    if (octets === null) {
      return null;
    }
    ipv4Tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    addr = addr.slice(0, lastColon);
    if (addr.endsWith(":")) {
      // Preserve "::" when the IPv4 suffix immediately followed "::" (e.g. "::ffff:1.2.3.4" -> "::ffff" is fine, "::1.2.3.4" -> ":")
      addr = `${addr}:`;
    }
  }

  const targetGroupCount = ipv4Tail ? 6 : 8;
  const doubleColonParts = addr.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSide = (side: string): number[] | null => {
    if (side === "") {
      return [];
    }
    const parts = side.split(":");
    const result: number[] = [];
    for (const part of parts) {
      if (!HEX_GROUP_RE.test(part)) {
        return null;
      }
      result.push(Number.parseInt(part, 16));
    }
    return result;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0] as string);
    const right = parseSide(doubleColonParts[1] as string);
    if (left === null || right === null) {
      return null;
    }
    const missing = targetGroupCount - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const all = parseSide(doubleColonParts[0] as string);
    if (all === null || all.length !== targetGroupCount) {
      return null;
    }
    groups = all;
  }

  if (ipv4Tail) {
    groups.push(ipv4Tail[0], ipv4Tail[1]);
  }
  return groups;
}

export class InvalidClientIpError extends Error {
  readonly status = 400;
  readonly code = "invalid_request";

  constructor(message: string) {
    super(message);
    this.name = "InvalidClientIpError";
  }
}

export function normalizeClientIp(rawIp: string): string {
  const trimmed = rawIp.trim().toLowerCase();
  if (trimmed.length === 0) {
    throw new InvalidClientIpError("Client IP address must not be empty");
  }
  if (!trimmed.includes(":")) {
    return trimmed;
  }
  const groups = parseIpv6Groups(trimmed);
  if (groups === null || groups.length !== 8) {
    throw new InvalidClientIpError("Malformed IPv6 client address");
  }
  // IPv4-mapped IPv6 (::ffff:0:0/96) -> normalize to canonical IPv4 so mapped IPv4 clients do not collide in one /64
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const g6 = groups[6] as number;
    const g7 = groups[7] as number;
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  }
  const prefix = groups
    .slice(0, 4)
    .map((g) => g.toString(16).padStart(4, "0"))
    .join(":");
  return `${prefix}::/64`;
}

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  return cfIp && cfIp.length > 0 ? normalizeClientIp(cfIp) : "local";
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
