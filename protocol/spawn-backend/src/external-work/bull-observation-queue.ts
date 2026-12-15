import type { SqlLike } from "../common";

type Policy = { spacingMs: number; leaseMs: number; retryMs: number; maxPending: number; maxPendingPerRoom: number };
export type BullObservationLease = { orderId: string; roomId: string; generation: number; expiresAt: number };
type Row = { order_id: string; room_id: string; first_at: number; due_at: number; generation: number; expires_at: number; dirty: number };
type Gate = { next_at: number; sequence: number };
type Priority = { order_id: string; room_id: string };
type Parked = Priority & { first_at: number; due_at: number };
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
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_obs_global_priority (id INTEGER PRIMARY KEY CHECK(id=1), order_id TEXT NOT NULL, room_id TEXT NOT NULL)`);
    // Only previously admitted wakes are parked. This is durable scheduling metadata,
    // not a second admission, original order, or financial liability.
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_obs_parked (order_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, first_at INTEGER NOT NULL, due_at INTEGER NOT NULL)`);
  }
  private one<T>(query: string, ...args: unknown[]): T | undefined {
    return Array.from(this.sql.exec<T>(query, ...args))[0];
  }
  private gate(): Gate {
    const gate = this.one<Gate>("SELECT next_at,sequence FROM bull_obs_gate WHERE id=1");
    if (
      !gate ||
      !Number.isSafeInteger(gate.next_at) ||
      gate.next_at < 0 ||
      !Number.isSafeInteger(gate.sequence) ||
      gate.sequence < 0
    )
      throw new Error("Corrupt Bull observation gate");
    return gate;
  }
  private globalPriority() {
    return this.one<Priority>("SELECT order_id,room_id FROM bull_obs_global_priority WHERE id=1");
  }
  private roomPriority(roomId: string) {
    return this.one<Priority>("SELECT order_id,room_id FROM bull_obs_deferred WHERE room_id=?", roomId);
  }
  private clearPriority(orderId: string) {
    this.sql.exec("DELETE FROM bull_obs_global_priority WHERE order_id=?", orderId);
    this.sql.exec("DELETE FROM bull_obs_deferred WHERE order_id=?", orderId);
  }
  private assertQueueRow(row: Row) {
    if (
      !Number.isSafeInteger(row.first_at) || row.first_at < 0 ||
      !Number.isSafeInteger(row.due_at) || row.due_at < row.first_at ||
      !Number.isSafeInteger(row.generation) || row.generation < 0 ||
      !Number.isSafeInteger(row.expires_at) || row.expires_at < 0 ||
      (row.dirty !== 0 && row.dirty !== 1) ||
      (row.expires_at > 0 && (row.generation === 0 || row.expires_at <= row.due_at))
    )
      throw new Error("Corrupt Bull observation row");
  }
  private assertParkedRow(row: Parked) {
    if (
      !Number.isSafeInteger(row.first_at) || row.first_at < 0 ||
      !Number.isSafeInteger(row.due_at) || row.due_at < row.first_at
    )
      throw new Error("Corrupt Bull observation row");
  }
  private parked(orderId: string) {
    return this.one<Parked>("SELECT * FROM bull_obs_parked WHERE order_id=?", orderId);
  }
  private park(row: Row, due: number) {
    this.sql.exec("INSERT INTO bull_obs_parked(order_id,room_id,first_at,due_at) VALUES(?,?,?,?)", row.order_id, row.room_id, row.first_at, due);
    this.sql.exec("DELETE FROM bull_obs_queue WHERE order_id=?", row.order_id);
  }
  /** Coalesce hints, including durable parked wakes. Full queues require a later
   * rescan of the original journal. Callbacks cannot consume a reserved slot. */
  wake(orderId: string, roomId: string, now: number): "queued" | "coalesced" | "full" {
    time(now);
    if (!orderId || !roomId) throw new Error("Missing canonical Bull order or room");
    const result = this.tx(() => this.enqueue(orderId, roomId, now, true));
    return result === "global_full" || result === "room_full" ? "full" : result;
  }
  private enqueue(orderId: string, roomId: string, now: number, dirty: boolean): WakeResult {
    if (!orderId || !roomId) throw new Error("Missing canonical Bull order or room");
    const row = this.one<Row>("SELECT * FROM bull_obs_queue WHERE order_id=?", orderId);
    if (row) this.assertQueueRow(row);
    if (row) {
      if (row.room_id !== roomId) throw new Error("Bull observation room mismatch");
      if (dirty && row.expires_at > now) this.sql.exec("UPDATE bull_obs_queue SET dirty=1 WHERE order_id=?", orderId);
      return "coalesced";
    }
    const parked = this.parked(orderId);
    if (parked) this.assertParkedRow(parked);
    if (parked && parked.room_id !== roomId) throw new Error("Bull observation room mismatch");
    // A parked wake is already durable. Only the canonical sweep may promote it.
    if (dirty && parked) return "coalesced";
    const global = this.globalPriority();
    if (global?.order_id === orderId && global.room_id !== roomId) throw new Error("Bull observation room mismatch");
    if (dirty && global && global.order_id !== orderId) return "global_full";
    const priority = this.roomPriority(roomId);
    if (dirty && priority && priority.order_id !== orderId) return "room_full";
    const roomCount = this.one<{ n: number }>("SELECT count(*) n FROM bull_obs_queue WHERE room_id=?", roomId)!.n;
    if (roomCount >= this.policy.maxPendingPerRoom) return "room_full";
    const count = this.one<{ n: number }>("SELECT count(*) n FROM bull_obs_queue")!.n;
    if (count >= this.policy.maxPending) return "global_full";
    this.sql.exec("INSERT OR IGNORE INTO bull_obs_rooms VALUES(?,0)", roomId);
    this.sql.exec("INSERT INTO bull_obs_queue(order_id,room_id,first_at,due_at) VALUES(?,?,?,?)", orderId, roomId, parked?.first_at ?? now, parked?.due_at ?? now);
    this.sql.exec("DELETE FROM bull_obs_parked WHERE order_id=?", orderId);
    // An admitted original no longer needs its room or global reservation,
    // as in the sweep. A callback that admits it must not leave either
    // reserved: the global row would refuse every later callback.
    this.sql.exec("DELETE FROM bull_obs_deferred WHERE order_id=?", orderId);
    this.sql.exec("DELETE FROM bull_obs_global_priority WHERE order_id=?", orderId);
    return "queued";
  }
  /** A trusted, synchronous source pages retained originals in strictly increasing ASCII ID order.
   * Cursor, reservations and queue writes share a transaction. The first globally
   * blocked original reserves admission ahead of fresh callbacks. Room-full originals
   * reserve their room, not the entire queue. Parked wakes keep their age and retry deadline.
   * A room reservation whose original the ordered scan has passed without reading is removed.
   * Periodic scans coalesce without marking a live lease dirty (only actual hints do that). */
  sweep(readPage: (after: string | null, limit: number) => BullRecoveryEntry[], now: number, limit: number) {
    time(now);
    positive(limit);
    if (limit > 256) throw new RangeError("Bull recovery page too large");
    return this.tx(() => {
      let after = this.one<{ after_id: string | null }>("SELECT after_id FROM bull_obs_scan WHERE id=1")!.after_id;
      const start = after, examined = new Set<string>();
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
        let global = this.globalPriority();
        // A retained original is not normally deleted. If a complete ordered page
        // has passed it, remove only the obsolete scheduling reservation.
        if (global && row.orderId > global.order_id) {
          this.clearPriority(global.order_id);
          global = undefined;
        }
        if (row.disposition === "eligible") {
          const priorRoom = this.one<Priority>("SELECT order_id,room_id FROM bull_obs_deferred WHERE order_id=?", row.orderId);
          const parked = this.parked(row.orderId);
          if (parked) this.assertParkedRow(parked);
          if ((priorRoom && priorRoom.room_id !== row.roomId) ||
              (global?.order_id === row.orderId && global.room_id !== row.roomId) ||
              (parked && parked.room_id !== row.roomId)) throw new Error("Bull observation room mismatch");
          const priority = this.roomPriority(row.roomId);
          if ((global && global.order_id !== row.orderId) ||
              (priority && priority.order_id !== row.orderId) ||
              (parked && parked.due_at > now)) {
            // A newly inserted earlier ID must not steal the reserved slot.
            // A parked backoff does not consume active queue capacity.
            if (global?.order_id === row.orderId) this.sql.exec("DELETE FROM bull_obs_global_priority WHERE id=1");
            report.deferred++;
          } else {
            const result = this.enqueue(row.orderId, row.roomId, now, false);
            if (result === "global_full") {
              this.sql.exec("INSERT OR IGNORE INTO bull_obs_global_priority VALUES(1,?,?)", row.orderId, row.roomId);
              report.globalFull = true;
              break;
            }
            if (result === "room_full") {
              this.sql.exec("DELETE FROM bull_obs_global_priority WHERE order_id=?", row.orderId);
              this.sql.exec("INSERT OR IGNORE INTO bull_obs_deferred(room_id,order_id) VALUES(?,?)", row.roomId, row.orderId);
              report.roomFull++;
            } else {
              this.clearPriority(row.orderId);
              report[result]++;
            }
          }
        } else {
          this.clearPriority(row.orderId);
          if (row.disposition === "terminal") this.sql.exec("DELETE FROM bull_obs_parked WHERE order_id=?", row.orderId);
          report[row.disposition]++;
        }
        report.examined++;
        examined.add(row.orderId);
        after = row.orderId;
      }
      const complete = !report.globalFull && page.length < limit;
      if (complete || after !== start) {
        // The page lists every retained ID in the range it covered. A room
        // reservation inside that range that was not read belongs to a missing
        // original; like the global one, it must not hold its room forever.
        const reserved = Array.from(complete
          ? this.sql.exec<{ order_id: string }>("SELECT order_id FROM bull_obs_deferred WHERE order_id>?", start ?? "")
          : this.sql.exec<{ order_id: string }>("SELECT order_id FROM bull_obs_deferred WHERE order_id>? AND order_id<=?", start ?? "", after));
        for (const { order_id } of reserved)
          if (!examined.has(order_id)) this.sql.exec("DELETE FROM bull_obs_deferred WHERE order_id=?", order_id);
      }
      if (complete) {
        // End of a complete scan: a missing original cannot permanently reserve
        // capacity. Its financial disposition is not inferred from its absence.
        this.sql.exec("DELETE FROM bull_obs_global_priority WHERE id=1");
        after = null;
        report.wrapped = true;
      }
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
      const gate = this.gate();
      if (gate.next_at > now || this.one("SELECT order_id FROM bull_obs_queue WHERE expires_at>? LIMIT 1", now)) return null;
      // A worker may die without finishing, or return after its lease expired.
      // Recover its wake before selecting another attempt so it cannot repeatedly
      // reclaim capacity reserved for another original. Only this transaction
      // changes expired scheduling state; stale workers still fail the exact fence.
      for (const expired of Array.from(this.sql.exec<Row>("SELECT * FROM bull_obs_queue WHERE expires_at>0 AND expires_at<=?", now))) {
        this.assertQueueRow(expired);
        const global = this.globalPriority(), priority = this.roomPriority(expired.room_id);
        if ((global && global.order_id !== expired.order_id) || (priority && priority.order_id !== expired.order_id))
          this.park(expired, time(Math.max(expired.due_at, now + this.policy.retryMs)));
      }
      const row = this.one<Row>(`SELECT q.* FROM bull_obs_queue q JOIN bull_obs_rooms r USING(room_id) WHERE q.due_at<=? AND q.expires_at<=? ORDER BY r.last_sequence,q.due_at,q.first_at,q.order_id LIMIT 1`, now, now);
      if (!row) return null;
      this.assertQueueRow(row);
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
      if (row) this.assertQueueRow(row);
      if (!row || row.room_id !== lease.roomId || row.generation !== lease.generation || row.expires_at !== lease.expiresAt || row.expires_at <= now) return false;
      if (outcome.kind === "observed" && !row.dirty) {
        this.sql.exec("DELETE FROM bull_obs_queue WHERE order_id=?", row.order_id);
      } else {
        const due = time(now + (outcome.kind === "observed" ? 0 : outcome.kind === "retry" ? this.policy.retryMs : Math.max(this.policy.retryMs, time(outcome.retryAfterMs))));
        if (outcome.kind === "throttled") this.sql.exec("UPDATE bull_obs_gate SET next_at=max(next_at,?) WHERE id=1", due);
        const global = this.globalPriority(), priority = this.roomPriority(row.room_id);
        if ((global && global.order_id !== row.order_id) || (priority && priority.order_id !== row.order_id)) {
          // An active row must yield even when a callback dirtied it or the
          // observation needs another attempt. Persist the exact follow-up before
          // freeing the slot; a callback cannot immediately promote this wake.
          this.park(row, due);
        } else {
          this.sql.exec("UPDATE bull_obs_queue SET due_at=?,expires_at=0,dirty=0 WHERE order_id=?", due, row.order_id);
        }
      }
      return true;
    });
  }
  /** Earliest useful dispatch or crashed-lease recovery, including shared
   * spacing and the single live lease. The host also schedules canonical sweeps
   * for parked or missed hints even when this returns null. */
  nextWakeAt(now: number): number | null {
    time(now);
    return this.tx(() => {
      const gate = this.gate();
      const pending = this.one<{ ready_at: number | null; lease_until: number | null }>(
        "SELECT min(max(due_at,expires_at)) ready_at,max(expires_at) lease_until FROM bull_obs_queue"
      )!;
      if (pending.ready_at === null) return null;
      return Math.max(now, gate.next_at, pending.ready_at, pending.lease_until ?? 0);
    });
  }
  /** Parked follow-ups remain outstanding but are not active queue admissions. */
  parkedStats(now: number) {
    time(now);
    const rooms = Array.from(this.sql.exec<{ room_id: string; pending: number; first_at: number }>("SELECT room_id,count(*) pending,min(first_at) first_at FROM bull_obs_parked GROUP BY room_id ORDER BY room_id"));
    return { pending: rooms.reduce((n, r) => n + r.pending, 0), oldestWakeAgeMs: rooms.reduce((n, r) => Math.max(n, now - r.first_at), 0), rooms: rooms.map(r => ({ roomId: r.room_id, pending: r.pending, oldestWakeAgeMs: Math.max(0, now - r.first_at) })) };
  }
  /** Active queue telemetry only; monetary liability and held seller capacity remain in the original order journal. */
  stats(now: number) {
    time(now);
    const rooms = Array.from(this.sql.exec<{ room_id: string; pending: number; first_at: number }>("SELECT room_id,count(*) pending,min(first_at) first_at FROM bull_obs_queue GROUP BY room_id ORDER BY room_id"));
    return { pending: rooms.reduce((n, r) => n + r.pending, 0), oldestWakeAgeMs: rooms.reduce((n, r) => Math.max(n, now - r.first_at), 0), rooms: rooms.map(r => ({ roomId: r.room_id, pending: r.pending, oldestWakeAgeMs: Math.max(0, now - r.first_at) })) };
  }
}
