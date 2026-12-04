import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BullObservationQueue } from "../src/external-work/bull-observation-queue.ts";

function fixture(run, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bull-obs-"));
  const connections = [];
  function open() {
    const db = new DatabaseSync(join(dir, "queue.db"));
    connections.push(db);
    return new BullObservationQueue({ exec: (q, ...p) => db.prepare(q).all(...p) }, fn => {
      db.exec("BEGIN IMMEDIATE");
      try { const result = fn(); db.exec("COMMIT"); return result; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    }, { spacingMs: 10, leaseMs: 50, retryMs: 20, maxPending: 300, maxPendingPerRoom: 100, ...overrides });
  }
  try { run(open); } finally { connections.forEach(db => db.close()); rmSync(dir, { recursive: true, force: true }); }
}

test("100 rooms contend with a busy room, all receive a turn before a second busy-room read", () => fixture(open => {
  let a = open(), b = open();
  for (let i = 0; i < 100; i++) a.wake(`heavy-${i}`, "busy", 0);
  for (let i = 0; i < 99; i++) a.wake(`order-${i}`, `room-${i}`, 1);
  const seen = new Set();
  for (let i = 0; i < 100; i++) {
    const now = 10 + i * 10;
    const lease = a.claim(now);
    assert.ok(lease);
    assert.equal(b.claim(now), null);
    assert.ok(!seen.has(lease.roomId));
    seen.add(lease.roomId);
    assert.equal(b.finish(lease, now + 1, { kind: "observed" }), true);
    if (i === 40) a = open();
  }
  assert.equal(seen.size, 100);
  assert.equal(a.stats(1010).pending, 99);
  assert.equal(a.stats(1010).oldestWakeAgeMs, 1010);
}));

test("shared 429 pause survives restart, unrelated room can proceed only after Retry-After", () => fixture(open => {
  const a = open();
  a.wake("a", "r1", 100); a.wake("b", "r2", 100);
  const lease = a.claim(100);
  assert.equal(a.finish(lease, 101, { kind: "throttled", retryAfterMs: 120 }), true);
  const b = open();
  assert.equal(b.claim(220), null);
  assert.equal(b.claim(221).orderId, "b");
  assert.equal(b.stats(221).pending, 2);
}));

test("expired worker cannot acknowledge a successor or a requeued original", () => fixture(open => {
  const a = open(); a.wake("a", "r", 0);
  const old = a.claim(0), b = open();
  assert.equal(b.claim(49), null);
  const next = b.claim(50);
  assert.equal(next.orderId, old.orderId);
  assert.notEqual(next.generation, old.generation);
  assert.equal(a.finish(old, 51, { kind: "observed" }), false);
  assert.equal(b.finish(next, 51, { kind: "observed" }), true);
  b.wake("a", "r", 60);
  const third = a.claim(60);
  assert.notEqual(third.generation, next.generation);
  assert.equal(a.finish(next, 61, { kind: "observed" }), false);
  assert.equal(b.stats(61).pending, 1);
}));

test("duplicate wakes coalesce and a callback during a lease is not lost", () => fixture(open => {
  const a = open();
  assert.equal(a.wake("a", "r", 0), "queued");
  assert.equal(a.wake("a", "r", 0), "coalesced");
  assert.throws(() => a.wake("a", "other", 0), /room mismatch/);
  const first = a.claim(0), b = open();
  for (let i = 0; i < 100; i++) assert.equal(b.wake("a", "r", 1), "coalesced");
  assert.equal(a.finish(first, 2, { kind: "observed" }), true);
  assert.equal(b.stats(2).pending, 1);
  assert.equal(b.claim(9), null);
  assert.equal(b.finish(b.claim(10), 11, { kind: "observed" }), true);
  assert.equal(a.stats(11).pending, 0);
}));

test("bounded backlog and outage retry retain original age; full is explicit", () => fixture(open => {
  const a = open(); a.wake("a", "r", 0);
  assert.equal(a.wake("b", "r2", 1), "full");
  assert.equal(a.finish(a.claim(0), 1, { kind: "retry" }), true);
  const b = open(); assert.equal(b.claim(20), null);
  assert.deepEqual(b.stats(20), { pending: 1, oldestWakeAgeMs: 20, rooms: [{ roomId: "r", pending: 1, oldestWakeAgeMs: 20 }] });
  assert.equal(b.finish(b.claim(21), 22, { kind: "observed" }), true);
  assert.equal(b.wake("b", "r2", 22), "queued");
}, { maxPending: 1, maxPendingPerRoom: 1 }));

test("a busy room cannot consume the reserved room admission budget", () => fixture(open => {
  const a = open();
  assert.equal(a.wake("busy-1", "busy", 0), "queued");
  assert.equal(a.wake("busy-2", "busy", 0), "full");
  for (let i = 0; i < 99; i++) assert.equal(a.wake(`other-${i}`, `room-${i}`, 0), "queued");
  assert.equal(a.stats(1).pending, 100);
}, { maxPending: 100, maxPendingPerRoom: 1 }));
