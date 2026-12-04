import type { SqlLike } from "../common";

type Policy = { spacingMs: number; leaseMs: number; retryMs: number; maxPending: number; maxPendingPerRoom: number };
export type BullObservationLease = { orderId: string; roomId: string; generation: number; expiresAt: number };
type Row = { order_id: string; room_id: string; first_at: number; due_at: number; generation: number; expires_at: number; dirty: number };
type Gate = { next_at: number; sequence: number };
export type BullRecoveryEntry =
  | { orderId: string; disposition: "eligible"; roomId: string }
  | { orderId: string; disposition: "inactive" | "terminal" | "unbound" | "corrupt" };
type WakeResult = "queued" | "coalesced" | "global_full" | "room_full";


function positive(n: number) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError("Invalid Bull queue policy");
  return n;
}
function time(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("Invalid Bull queue clock");
  return n;
}

/** One instance of this journal per provider egress scope, shared by all rooms.
 * Only schedules reads of retained original orders; never admits work or records financial outcomes.
 * The host supplies authenticated, canonical room/order IDs and a real storage transaction. */
export class BullObservationQueue {
  private readonly sql: SqlLike;
  private readonly tx: <T>(fn: () => T) => T;
  private readonly policy: Policy;
  constructor(sql: SqlLike, tx: <T>(fn: () => T) => T, policy: Policy) {
    this.sql = sql;
    this.tx = tx;
    for (const n of [policy.spacingMs, policy.leaseMs, policy.retryMs, policy.maxPending, policy.maxPendingPerRoom]) positive(n);
    if (policy.maxPendingPerRoom > policy.maxPending) throw new RangeError("Invalid Bull room quota");
    this.policy = { ...policy };
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_obs_gate (id INTEGER PRIMARY KEY CHECK(id=1), next_at INTEGER NOT NULL, sequence INTEGER NOT NULL)`);
    sql.exec(`INSERT OR IGNORE INTO bull_obs_gate VALUES(1,0,0)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_obs_rooms (room_id TEXT PRIMARY KEY, last_sequence INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_obs_queue (order_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, first_at INTEGER NOT NULL, due_at INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS bull_obs_due ON bull_obs_queue(due_at,expires_at)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS bull_obs_by_room ON bull_obs_queue(room_id)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_obs_scan (id INTEGER PRIMARY KEY CHECK(id=1), after_id TEXT)`);
    sql.exec(`INSERT OR IGNORE INTO bull_obs_scan VALUES(1,NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_obs_deferred (room_id TEXT PRIMARY KEY, order_id TEXT UNIQUE NOT NULL)`);
  }
  private one<T>(query: string, ...args: unknown[]): T | undefined {
    return Array.from(this.sql.exec<T>(query, ...args))[0];
  }
  /** Coalesce hints; a hint during a lease requests another read. Full queues require a later rescan of the original journal. */
  wake(orderId: string, roomId: string, now: number): "queued" | "coalesced" | "full" {
    time(now);
    if (!orderId || !roomId) throw new Error("Missing canonical Bull order or room");
    const result = this.tx(() => this.enqueue(orderId, roomId, now, true));
    return result === "global_full" || result === "room_full" ? "full" : result;
  }
  private enqueue(orderId: string, roomId: string, now: number, dirty: boolean): WakeResult {
    if (!orderId || !roomId) throw new Error("Missing canonical Bull order or room");
    const row = this.one<Row>("SELECT * FROM bull_obs_queue WHERE order_id=?", orderId);
    if (row) {
      if (row.room_id !== roomId) throw new Error("Bull observation room mismatch");
      if (dirty && row.expires_at > now) this.sql.exec("UPDATE bull_obs_queue SET dirty=1 WHERE order_id=?", orderId);
      return "coalesced";
    }
    // A repeated callback must not consume a room slot ahead of the original
    // already deferred by a canonical sweep. It remains recoverable by rescan.
    if (dirty) {
      const priority = this.one<{ order_id: string }>("SELECT order_id FROM bull_obs_deferred WHERE room_id=?", roomId);
      if (priority && priority.order_id !== orderId) return "room_full";
    }
    const count = this.one<{ n: number }>("SELECT count(*) n FROM bull_obs_queue")!.n;
    const roomCount = this.one<{ n: number }>("SELECT count(*) n FROM bull_obs_queue WHERE room_id=?", roomId)!.n;
    if (count >= this.policy.maxPending) return "global_full";
    if (roomCount >= this.policy.maxPendingPerRoom) return "room_full";
    this.sql.exec("INSERT OR IGNORE INTO bull_obs_rooms VALUES(?,0)", roomId);
    this.sql.exec("INSERT INTO bull_obs_queue(order_id,room_id,first_at,due_at) VALUES(?,?,?,?)", orderId, roomId, now, now);
    return "queued";
  }
  /** A trusted, synchronous source pages retained originals in strictly increasing ASCII ID order.
   * Cursor and queue writes share a transaction. A full global queue cannot skip the blocked
   * original; the first per-room-full original gets priority over previously polled
   * originals in that room next pass, without blocking other rooms.
   * Periodic scans coalesce without marking a live lease dirty (only actual hints do that). */
  sweep(readPage: (after: string | null, limit: number) => BullRecoveryEntry[], now: number, limit: number) {
    time(now);
    positive(limit);
    if (limit > 256) throw new RangeError("Bull recovery page too large");
    return this.tx(() => {
      let after = this.one<{ after_id: string | null }>("SELECT after_id FROM bull_obs_scan WHERE id=1")!.after_id;
      const page = readPage(after, limit);
      if (page.length > limit) throw new Error("Bull recovery page exceeds limit");
      let previous = after;
      for (const row of page) {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(row.orderId) || (previous !== null && row.orderId <= previous)) throw new Error("Bull recovery page out of order");
        if (row.disposition !== "eligible" && row.disposition !== "inactive" && row.disposition !== "terminal" && row.disposition !== "unbound" && row.disposition !== "corrupt") throw new Error("Unknown Bull recovery disposition");
        previous = row.orderId;
      }
      const report = { examined: 0, queued: 0, coalesced: 0, inactive: 0, terminal: 0, unbound: 0, corrupt: 0, roomFull: 0, deferred: 0, globalFull: false, wrapped: false };
      for (const row of page) {
        if (row.disposition === "eligible") {
          const priorRoom = this.one<{ room_id: string }>("SELECT room_id FROM bull_obs_deferred WHERE order_id=?", row.orderId);
          if (priorRoom && priorRoom.room_id !== row.roomId) throw new Error("Bull observation room mismatch");
          const priority = this.one<{ order_id: string }>("SELECT order_id FROM bull_obs_deferred WHERE room_id=?", row.roomId);
          if (priority && priority.order_id !== row.orderId) {
            report.deferred++;
          } else {
            const result = this.enqueue(row.orderId, row.roomId, now, false);
            if (result === "global_full") { report.globalFull = true; break; }
            if (result === "room_full") {
              this.sql.exec("INSERT OR IGNORE INTO bull_obs_deferred(room_id,order_id) VALUES(?,?)", row.roomId, row.orderId);
              report.roomFull++;
            } else {
              this.sql.exec("DELETE FROM bull_obs_deferred WHERE order_id=?", row.orderId);
              report[result]++;
            }
          }
        } else {
          this.sql.exec("DELETE FROM bull_obs_deferred WHERE order_id=?", row.orderId);
          report[row.disposition]++;
        }
        report.examined++;
        after = row.orderId;
      }
      if (!report.globalFull && page.length < limit) { after = null; report.wrapped = true; }
      this.sql.exec("UPDATE bull_obs_scan SET after_id=? WHERE id=1", after);
      return report;
    });
  }
  current(lease: BullObservationLease, now: number) {
    time(now);
    const row = this.one<Row>("SELECT * FROM bull_obs_queue WHERE order_id=?", lease.orderId);
    return !!row && row.room_id === lease.roomId && row.generation === lease.generation && row.expires_at === lease.expiresAt && row.expires_at > now;
  }
  /** Lease one eligible original, least-recently-served room first. No parallel live leases in the same scope. */
  claim(now: number): BullObservationLease | null {
    time(now);
    return this.tx(() => {
      const gate = this.one<Gate>("SELECT next_at,sequence FROM bull_obs_gate WHERE id=1")!;
      if (gate.next_at > now || this.one("SELECT order_id FROM bull_obs_queue WHERE expires_at>? LIMIT 1", now)) return null;
      const row = this.one<Row>(`SELECT q.* FROM bull_obs_queue q JOIN bull_obs_rooms r USING(room_id) WHERE q.due_at<=? AND q.expires_at<=? ORDER BY r.last_sequence,q.due_at,q.first_at,q.order_id LIMIT 1`, now, now);
      if (!row) return null;
      const generation = positive(gate.sequence + 1), expiresAt = time(now + this.policy.leaseMs);
      this.sql.exec("UPDATE bull_obs_gate SET sequence=?,next_at=? WHERE id=1", generation, time(now + this.policy.spacingMs));
      this.sql.exec("UPDATE bull_obs_rooms SET last_sequence=? WHERE room_id=?", generation, row.room_id);
      this.sql.exec("UPDATE bull_obs_queue SET generation=?,expires_at=?,dirty=0 WHERE order_id=?", generation, expiresAt, row.order_id);
      return { orderId: row.order_id, roomId: row.room_id, generation, expiresAt };
    });
  }
  /** A successful read acknowledges this wake only, not a financial disposition. 429 delay applies to the whole egress scope. */
  finish(lease: BullObservationLease, now: number, outcome: { kind: "observed" } | { kind: "retry" } | { kind: "throttled"; retryAfterMs: number }): boolean {
    time(now);
    return this.tx(() => {
      const row = this.one<Row>("SELECT * FROM bull_obs_queue WHERE order_id=?", lease.orderId);
      if (!row || row.room_id !== lease.roomId || row.generation !== lease.generation || row.expires_at !== lease.expiresAt || row.expires_at <= now) return false;
      if (outcome.kind === "observed" && !row.dirty) {
        this.sql.exec("DELETE FROM bull_obs_queue WHERE order_id=?", row.order_id);
      } else {
        const due = time(now + (outcome.kind === "observed" ? 0 : outcome.kind === "retry" ? this.policy.retryMs : Math.max(this.policy.retryMs, time(outcome.retryAfterMs))));
        if (outcome.kind === "throttled") this.sql.exec("UPDATE bull_obs_gate SET next_at=max(next_at,?) WHERE id=1", due);
        this.sql.exec("UPDATE bull_obs_queue SET due_at=?,expires_at=0,dirty=0 WHERE order_id=?", due, row.order_id);
      }
      return true;
    });
  }
  /** Queue telemetry only; monetary liability and held seller capacity remain in the original order journal. */
  stats(now: number) {
    time(now);
    const rooms = Array.from(this.sql.exec<{ room_id: string; pending: number; first_at: number }>("SELECT room_id,count(*) pending,min(first_at) first_at FROM bull_obs_queue GROUP BY room_id ORDER BY room_id"));
    return { pending: rooms.reduce((n, r) => n + r.pending, 0), oldestWakeAgeMs: rooms.reduce((n, r) => Math.max(n, now - r.first_at), 0), rooms: rooms.map(r => ({ roomId: r.room_id, pending: r.pending, oldestWakeAgeMs: Math.max(0, now - r.first_at) })) };
  }
}
