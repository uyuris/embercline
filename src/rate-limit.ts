import type { RateLimitExceededBody } from "./types.ts";

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const POST_OBSERVATIONS_LIMIT = 40;
export const GET_WEATHER_LIMIT = 120;
export const MAX_RATE_LIMIT_ENTRIES = 4096;

/** Accepted sends of one source within any 60 minutes. */
export const SOURCE_SEND_LIMIT = 300;
export const SOURCE_WINDOW_MS = 3_600_000;
/** Two periods are kept at a time, so at most 8,192 entries exist. */
export const MAX_SOURCES_PER_PERIOD = 4096;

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

function generateSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The first 128 bits of the SHA-256 of `text`, in hex. */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest, 0, 16), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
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
      this.salt = generateSalt();
    }
    return this.salt;
  }

  private async hashKey(scope: string, rawClientKey: string): Promise<string> {
    const hex = await sha256Hex(`${this.getSalt()}:${scope}:${rawClientKey}`);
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

interface SaltPeriod {
  index: number;
  salt: string;
  /** Times of the accepted sends by salted hash, least recently accepted source first. */
  acceptedAt: Map<string, number[]>;
}

/** Salted hashes of one source: one for each period that the last 60 minutes can touch. */
export interface HashedSource {
  current: { period: SaltPeriod; hash: string };
  previous: { period: SaltPeriod; hash: string } | null;
}

export interface SourceSendLimiterOptions {
  maxSourcesPerPeriod?: number;
}

/**
 * Counts the accepted sends of each source in memory. The salt changes every 60 minutes.
 * The previous period is kept with its salt until no send of it is within 60 minutes, and
 * a send is counted in the period in which it was accepted.
 */
export class SourceSendLimiter {
  private readonly maxSourcesPerPeriod: number;
  private readonly periods = new Map<number, SaltPeriod>();

  constructor(options?: SourceSendLimiterOptions) {
    this.maxSourcesPerPeriod = validatePositiveInt(
      options?.maxSourcesPerPeriod ?? MAX_SOURCES_PER_PERIOD,
      "maxSourcesPerPeriod",
    );
  }

  dropExpiredPeriods(nowMs: number): void {
    const oldestIndex = Math.floor(nowMs / SOURCE_WINDOW_MS) - 1;
    for (const index of this.periods.keys()) {
      if (index < oldestIndex) {
        this.periods.delete(index);
      }
    }
  }

  async hashSource(source: string, nowMs: number): Promise<HashedSource> {
    this.dropExpiredPeriods(nowMs);
    const index = Math.floor(nowMs / SOURCE_WINDOW_MS);
    let current = this.periods.get(index);
    if (!current) {
      current = { index, salt: generateSalt(), acceptedAt: new Map() };
      this.periods.set(index, current);
    }
    const previous = this.periods.get(index - 1);
    const [currentHash, previousHash] = await Promise.all([
      sha256Hex(`${current.salt}:${source}`),
      previous ? sha256Hex(`${previous.salt}:${source}`) : "",
    ]);
    return {
      current: { period: current, hash: currentHash },
      previous: previous ? { period: previous, hash: previousHash } : null,
    };
  }

  /** False when the salt changed while the source was being hashed. */
  isCurrent(source: HashedSource, nowMs: number): boolean {
    return source.current.period.index === Math.floor(nowMs / SOURCE_WINDOW_MS);
  }

  /** Seconds until the source may send again, or 0 if it may send now. */
  retryAfterSeconds(source: HashedSource, nowMs: number): number {
    const recent = [source.previous, source.current]
      .flatMap((entry) => entry?.period.acceptedAt.get(entry.hash) ?? [])
      .filter((acceptedMs) => acceptedMs > nowMs - SOURCE_WINDOW_MS);
    if (recent.length < SOURCE_SEND_LIMIT) {
      return 0;
    }
    const oldestMs = recent[0] as number;
    return Math.max(1, Math.ceil((oldestMs + SOURCE_WINDOW_MS - nowMs) / 1000));
  }

  /** A full period forgets its least recently accepted source to admit a new one. */
  recordAccepted(source: HashedSource, nowMs: number): void {
    const { period, hash } = source.current;
    const times = period.acceptedAt.get(hash) ?? [];
    period.acceptedAt.delete(hash);
    if (period.acceptedAt.size >= this.maxSourcesPerPeriod) {
      const [oldestHash] = period.acceptedAt.keys();
      period.acceptedAt.delete(oldestHash as string);
    }
    times.push(nowMs);
    period.acceptedAt.set(hash, times);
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
