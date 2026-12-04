import type { SqlLike } from "../common";

// Bull's published shared per-IP hourly buckets, observed 2026-12-04.
// A strictly spaced attempt is conservative for both rolling and fixed windows.
const spacingMs = { planner: 120_001, agreement: 30_001 } as const;
type Bucket = keyof typeof spacingMs;
const hourMs = 3_600_000;

function clock(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER)
    throw new RangeError("Invalid Bull provider clock");
  return value;
}
function add(now: number, delay: number) {
  return Math.min(Number.MAX_SAFE_INTEGER, now + delay);
}
export function bullRetryAt(header: string | null, now: number): number {
  clock(now);
  if (header !== null && /^\d+$/.test(header.trim())) {
    const seconds = Number(header.trim());
    return add(now, seconds * 1000);
  }
  // Only accept the standard HTTP-date form, not arbitrary Date.parse input.
  if (header !== null && /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) {
    const parsed = Date.parse(header);
    if (Number.isFinite(parsed) && new Date(parsed).toUTCString() === header) return Math.max(now, parsed);
  }
  return add(now, hourMs);
}

export class BullProviderRateLimited extends Error {
  constructor(retryAtMs: number) {
    super("Bull provider rate limited");
    this.retryAtMs = retryAtMs;
  }
  readonly retryAtMs: number;
}

/** Host-internal, one SQLite authority per actual egress scope, never per room.
 * Reserve before network dispatch. A lost reply consumes the attempt; no retry
 * or financial authority is implied. A late 429 can still extend the cooldown. */
export class BullProviderRateGate {
  private readonly sql: SqlLike;
  private readonly tx: <T>(fn: () => T) => T;
  constructor(sql: SqlLike, tx: <T>(fn: () => T) => T) {
    this.sql = sql;
    this.tx = tx;
    sql.exec("CREATE TABLE IF NOT EXISTS bull_provider_rate (bucket TEXT PRIMARY KEY, next_at INTEGER NOT NULL)");
    for (const bucket of ["planner", "agreement"] as const)
      sql.exec("INSERT OR IGNORE INTO bull_provider_rate VALUES(?,0)", bucket);
  }
  reserve(bucket: Bucket, now: number) {
    clock(now);
    return this.tx(() => {
      const row = Array.from(this.sql.exec<{ next_at: number }>("SELECT next_at FROM bull_provider_rate WHERE bucket=?", bucket))[0];
      if (!row) throw new Error("Unknown Bull provider bucket");
      if (row.next_at > now) throw new BullProviderRateLimited(row.next_at);
      this.sql.exec("UPDATE bull_provider_rate SET next_at=? WHERE bucket=?", add(now, spacingMs[bucket]), bucket);
    });
  }
  throttle(bucket: Bucket, now: number, header: string | null): never {
    const until = bullRetryAt(header, now);
    const next = this.tx(() => {
      this.sql.exec("UPDATE bull_provider_rate SET next_at=max(next_at,?) WHERE bucket=?", until, bucket);
      const row = Array.from(this.sql.exec<{ next_at: number }>("SELECT next_at FROM bull_provider_rate WHERE bucket=?", bucket))[0];
      if (!row) throw new Error("Unknown Bull provider bucket");
      return row.next_at;
    });
    throw new BullProviderRateLimited(next);
  }
}

/** Narrow transport for existing unsigned planners and provider agreement reads.
 * No signing, broadcasting, watch registration, or arbitrary outbound endpoint. */
export function bullProviderFetch(gate: BullProviderRateGate, now = Date.now, send: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    if (typeof input !== "string" && !(input instanceof URL)) throw new Error("Unsupported Bull provider request");
    const url = new URL(input);
    if (url.origin !== "https://www.bull.family" || url.username || url.password || url.hash) throw new Error("Unsupported Bull provider origin");
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    if (headers.has("authorization") || headers.has("cookie")) throw new Error("Unsupported Bull provider credentials");
    const chain = url.searchParams.get("chain");
    const reference = /^\/api\/v1\/agreements\/([^/]+)$/.exec(url.pathname)?.[1];
    const validReference = reference && (chain === "solana"
      ? /^[1-9A-HJ-NP-Za-km-z]{32,44}(%3A\d{1,20})?$/.test(reference)
      : /^[1-9]\d{0,77}$/.test(reference));
    let bucket: Bucket;
    if (method === "POST" && !url.search && (url.pathname === "/api/v1/templates" || url.pathname === "/api/v1/agreements")) {
      bucket = "planner";
    } else if (method === "GET" && validReference && [...url.searchParams.keys()].length === 1 && ["base", "arc", "robinhood", "elysium", "solana"].includes(chain ?? "")) {
      bucket = "agreement";
    } else throw new Error("Unsupported Bull provider operation");
    gate.reserve(bucket, now());
    const response = await send(url.href, { ...init, redirect: "manual", credentials: "omit" });
    if (response.status === 429) {
      const header = response.headers.get("retry-after");
      // Persist first: cancellation or a delayed body cannot erase the cooldown.
      try { gate.throttle(bucket, now(), header); }
      finally { void response.body?.cancel().catch(() => {}); }
    }
    return response;
  };
}
