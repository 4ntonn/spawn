import type { SqlLike } from "../common";

// Bull's published shared per-IP hourly buckets, observed 2026-12-04.
// A strictly spaced attempt is conservative for both rolling and fixed windows.
const spacingMs = { planner: 120_001, agreement: 30_001 } as const;
type Bucket = keyof typeof spacingMs;
export type BullPlannerPolicy = {
  maxWaitingRooms: number;
  demandTtlMs: number;
  claimWindowMs: number;
};
type PlannerPolicyRow = { max_rooms: number; demand_ttl: number; claim_window: number };
type PlannerDemand = { ticket: number; room_id: string; joined_at: number; seen_at: number; claim_until: number | null };
type WaitReason = "cooldown" | "wait_turn" | "queue_full";
type Wait = { retryAtMs: number; reason?: WaitReason };
const hourMs = 3_600_000;

// SQLite type affinity can retain text, reals, or out-of-range values in INTEGER
// columns. Stored rows are authority for spacing and queue order, so validate
// them before use and fail closed rather than comparing corrupt values.
function corruptRow(): never {
  throw new Error("Corrupt Bull provider rate row");
}
function storedInteger(value: unknown, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) corruptRow();
  return value;
}
function validateDemand(row: PlannerDemand): PlannerDemand {
  storedInteger(row.ticket, 1);
  if (typeof row.room_id !== "string" || !/^[A-Za-z0-9:_-]{1,256}$/.test(row.room_id)) corruptRow();
  storedInteger(row.joined_at, 0);
  storedInteger(row.seen_at, 0);
  if (row.claim_until !== null) storedInteger(row.claim_until, 0);
  return row;
}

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
  // Only SP/HTAB is HTTP optional whitespace (RFC 9110 section 5.6.3).
  // trim() also strips VT/FF/NBSP/BOM and friends, so a malformed
  // "\v0" read as a zero-second wait and erased the 429 cooldown
  // instead of taking the one-hour fallback below.
  const trimmed = header === null ? null : header.replace(/^[ \t]+|[ \t]+$/g, "");
  if (trimmed !== null && /^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return add(now, seconds * 1000);
  }
  // Accept the three HTTP-date forms (RFC 9110 section 5.6.7: recipients
  // must parse IMF-fixdate, RFC 850 and asctime), not arbitrary Date.parse
  // input. An obsolete-form date from a proxy otherwise fell through to the
  // one-hour fallback even when it named a time minutes away.
  if (trimmed !== null) {
    const parsed = parseHttpDate(trimmed, now);
    if (parsed !== null) return Math.max(now, parsed);
  }
  return add(now, hourMs);
}

const HTTP_MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const HTTP_WEEKDAYS: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6,
};

/** Strict HTTP-date (IMF-fixdate / RFC 850 / asctime) to epoch ms, or null. */
function parseHttpDate(value: string, now: number): number | null {
  const imf = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const rfc850 = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const asctime = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(value);
  let weekday: string, day: number, monthName: string, year: number;
  let hour: number, minute: number, second: number;
  if (imf) {
    weekday = imf[1]!; day = Number(imf[2]); monthName = imf[3]!;
    year = Number(imf[4]); hour = Number(imf[5]); minute = Number(imf[6]); second = Number(imf[7]);
  } else if (rfc850) {
    // RFC 9110: a two-digit year more than 50 years in the future is the
    // most recent past year with the same last two digits.
    const nowYear = new Date(now).getUTCFullYear();
    year = Math.floor((nowYear + 50) / 100) * 100 + Number(rfc850[4]);
    weekday = rfc850[1]!; day = Number(rfc850[2]); monthName = rfc850[3]!;
    hour = Number(rfc850[5]); minute = Number(rfc850[6]); second = Number(rfc850[7]);
  } else if (asctime) {
    weekday = asctime[1]!; monthName = asctime[2]!; day = Number(asctime[3]);
    hour = Number(asctime[4]); minute = Number(asctime[5]); second = Number(asctime[6]); year = Number(asctime[7]);
  } else {
    return null;
  }
  const month = HTTP_MONTHS[monthName];
  const weekdayIndex = HTTP_WEEKDAYS[weekday];
  if (month === undefined || weekdayIndex === undefined) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  if (rfc850) {
    const futureLimit = new Date(now);
    futureLimit.setUTCFullYear(futureLimit.getUTCFullYear() + 50);
    if (date.getTime() > futureLimit.getTime()) {
      year -= 100;
      date.setUTCFullYear(year, month, day);
      date.setUTCHours(hour, minute, second, 0);
    }
  }
  const parsed = date.getTime();
  // Reject rollovers (31 Feb, 24:00, leap second) and a weekday that does
  // not match the date, exactly as the IMF-fixdate round-trip did.
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month ||
    date.getUTCDate() !== day || date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second ||
    date.getUTCDay() !== weekdayIndex
  ) return null;
  return parsed;
}

export class BullProviderRateLimited extends Error {
  constructor(retryAtMs: number, reason?: WaitReason) {
    super("Bull provider rate limited");
    this.retryAtMs = retryAtMs;
    this.reason = reason;
  }
  readonly retryAtMs: number;
  readonly reason?: WaitReason;
}

/** Host-internal, one SQLite authority per actual egress scope, never per room.
 * Reserve before network dispatch. A lost reply consumes the attempt; no retry
 * or financial authority is implied. A late 429 can still extend the cooldown. */
export class BullProviderRateGate {
  private readonly sql: SqlLike;
  private readonly tx: <T>(fn: () => T) => T;
  constructor(sql: SqlLike, tx: <T>(fn: () => T) => T, plannerPolicy?: BullPlannerPolicy) {
    this.sql = sql;
    this.tx = tx;
    sql.exec("CREATE TABLE IF NOT EXISTS bull_provider_rate (bucket TEXT PRIMARY KEY, next_at INTEGER NOT NULL)");
    for (const bucket of ["planner", "agreement"] as const)
      sql.exec("INSERT OR IGNORE INTO bull_provider_rate VALUES(?,0)", bucket);
    sql.exec("CREATE TABLE IF NOT EXISTS bull_planner_policy (id INTEGER PRIMARY KEY CHECK(id=1), max_rooms INTEGER NOT NULL, demand_ttl INTEGER NOT NULL, claim_window INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS bull_planner_demand (ticket INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL UNIQUE, joined_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, claim_until INTEGER)");
    if (plannerPolicy) {
      const { maxWaitingRooms, demandTtlMs, claimWindowMs } = plannerPolicy;
      if (![maxWaitingRooms, demandTtlMs, claimWindowMs].every(n => Number.isSafeInteger(n) && n > 0) || claimWindowMs > demandTtlMs)
        throw new RangeError("Invalid Bull planner policy");
      this.tx(() => {
        sql.exec("INSERT OR IGNORE INTO bull_planner_policy VALUES(1,?,?,?)", maxWaitingRooms, demandTtlMs, claimWindowMs);
        const saved = this.plannerPolicy()!;
        if (saved.max_rooms !== maxWaitingRooms || saved.demand_ttl !== demandTtlMs || saved.claim_window !== claimWindowMs)
          throw new Error("Bull planner policy mismatch");
      });
    }
  }
  private one<T>(query: string, ...params: unknown[]): T | undefined {
    return Array.from(this.sql.exec<T>(query, ...params))[0];
  }
  private plannerPolicy() {
    const row = this.one<PlannerPolicyRow>("SELECT max_rooms,demand_ttl,claim_window FROM bull_planner_policy WHERE id=1");
    if (!row) return row;
    storedInteger(row.max_rooms, 1);
    storedInteger(row.demand_ttl, 1);
    storedInteger(row.claim_window, 1);
    if (row.claim_window > row.demand_ttl) corruptRow();
    return row;
  }
    private demands() {
    return Array.from(this.sql.exec<PlannerDemand>("SELECT ticket,room_id,joined_at,seen_at,claim_until FROM bull_planner_demand ORDER BY ticket")).map(validateDemand);
  }
  private nextAt(bucket: Bucket) {
    const row = this.one<{ next_at: number }>("SELECT next_at FROM bull_provider_rate WHERE bucket=?", bucket);
    if (!row) throw new Error("Unknown Bull provider bucket");
    return storedInteger(row.next_at, 0);
  }
  private head() {
    const row = this.one<PlannerDemand>("SELECT * FROM bull_planner_demand ORDER BY ticket LIMIT 1");
    return row ? validateDemand(row) : row;
  }
  /** Called only inside the shared rate transaction. A denied fresh caller
   * persists demand, not a quote payload, authorization, or autonomous job. */
  private plannerWait(roomKey: string | undefined, now: number, nextAt: number): Wait | null {
    const policy = this.plannerPolicy();
    if (!policy) {
      if (this.demands().length) corruptRow();
      if (roomKey !== undefined) throw new Error("Bull fair planner policy required");
      return nextAt > now ? { retryAtMs: nextAt } : null;
    }
    // Every connection, including one opened without the constructor policy,
    // observes the persisted opt-in and must supply the trusted canonical key.
    if (!roomKey || !/^[A-Za-z0-9:_-]{1,256}$/.test(roomKey))
      throw new Error("Bull planner requires canonical room");
    this.demands();
    this.sql.exec("DELETE FROM bull_planner_demand WHERE seen_at<=?", now - policy.demand_ttl);
    if (nextAt > now) {
      this.sql.exec("UPDATE bull_planner_demand SET claim_until=NULL WHERE claim_until IS NOT NULL");
    } else {
      const first = this.head();
      // Absent heads cannot indefinitely block another currently authorized room.
      // Other callers never refresh the head's opportunity window.
      if (first && first.room_id !== roomKey && first.claim_until !== null && first.claim_until <= now)
        this.sql.exec("DELETE FROM bull_planner_demand WHERE ticket=?", first.ticket);
    }
    const priorRow = this.one<PlannerDemand>("SELECT * FROM bull_planner_demand WHERE room_id=?", roomKey);
    const prior = priorRow ? validateDemand(priorRow) : priorRow;
    let full = false;
    if (prior) {
      this.sql.exec("UPDATE bull_planner_demand SET seen_at=max(seen_at,?) WHERE room_id=?", now, roomKey);
    } else {
      const count = storedInteger(this.one<{ n: number }>("SELECT count(*) n FROM bull_planner_demand")!.n, 0);
      full = count >= policy.max_rooms;
      if (!full) this.sql.exec("INSERT INTO bull_planner_demand(room_id,joined_at,seen_at) VALUES(?,?,?)", roomKey, now, now);
    }
    if (nextAt > now) return { retryAtMs: nextAt, reason: full ? "queue_full" : "cooldown" };
    const first = this.head();
    if (!first) throw new Error("Bull planner demand missing");
    if (first.room_id === roomKey) {
      this.sql.exec("DELETE FROM bull_planner_demand WHERE ticket=?", first.ticket);
      return null;
    }
    const until = first.claim_until ?? add(now, policy.claim_window);
    if (first.claim_until === null)
      this.sql.exec("UPDATE bull_planner_demand SET claim_until=? WHERE ticket=?", until, first.ticket);
    return { retryAtMs: until, reason: full ? "queue_full" : "wait_turn" };
  }
  reserve(bucket: Bucket, now: number, roomKey?: string) {
    clock(now);
    const wait = this.tx((): Wait | null => {
      const row = this.one<{ next_at: number }>("SELECT next_at FROM bull_provider_rate WHERE bucket=?", bucket);
      if (!row) throw new Error("Unknown Bull provider bucket");
      const nextAt = storedInteger(row.next_at, 0);
      const blocked = bucket === "planner" ? this.plannerWait(roomKey, now, nextAt) : nextAt > now ? { retryAtMs: nextAt } : null;
      if (blocked) return blocked;
      this.sql.exec("UPDATE bull_provider_rate SET next_at=? WHERE bucket=?", add(now, spacingMs[bucket]), bucket);
      return null;
    });
    // Throw after the transaction commits: rate-denied rooms retain their turn.
    if (wait) throw new BullProviderRateLimited(wait.retryAtMs, wait.reason);
  }
  /** Host-only aggregate scheduling telemetry, not financial liability. */
  plannerStats(now: number) {
    clock(now);
    const policy = this.plannerPolicy();
    if (!policy) {
      if (this.demands().length) corruptRow();
      return { enabled: false, waitingRooms: 0, oldestDemandAgeMs: 0 };
    }
    this.demands();
    const row = this.one<{ n: number; first_at: number | null }>("SELECT count(*) n,min(joined_at) first_at FROM bull_planner_demand WHERE seen_at>?", now - policy.demand_ttl)!;
    storedInteger(row.n, 0);
    if (row.first_at !== null) storedInteger(row.first_at, 0);
    if ((row.n === 0) !== (row.first_at === null)) corruptRow();
    return { enabled: true, waitingRooms: row.n, oldestDemandAgeMs: row.first_at === null ? 0 : Math.max(0, now - row.first_at) };
  }
  throttle(bucket: Bucket, now: number, header: string | null): never {
    const until = bullRetryAt(header, now);
    const next = this.tx(() => {
      this.nextAt(bucket);
      if (bucket === "planner") { this.plannerPolicy(); this.demands(); }
      this.sql.exec("UPDATE bull_provider_rate SET next_at=max(next_at,?) WHERE bucket=?", until, bucket);
      if (bucket === "planner") this.sql.exec("UPDATE bull_planner_demand SET claim_until=NULL WHERE claim_until IS NOT NULL");
      const row = Array.from(this.sql.exec<{ next_at: number }>("SELECT next_at FROM bull_provider_rate WHERE bucket=?", bucket))[0];
      if (!row) throw new Error("Unknown Bull provider bucket");
      return storedInteger(row.next_at, 0);
    });
    throw new BullProviderRateLimited(next);
  }
}

/** Narrow transport for existing unsigned planners and provider agreement reads.
 * No signing, broadcasting, watch registration, or arbitrary outbound endpoint. */
export function bullProviderFetch(gate: BullProviderRateGate, now = Date.now, send: typeof fetch = fetch, roomKey?: string): typeof fetch {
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
    gate.reserve(bucket, now(), roomKey);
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
