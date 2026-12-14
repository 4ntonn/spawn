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
  try { run(open, dir); } finally { connections.forEach(db => db.close()); rmSync(dir, { recursive: true, force: true }); }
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

// A journal of eligible originals. The first letter of an ID names its room.
function journal(ids) {
  const rows = () => ids.map(orderId => ({ orderId, roomId: "r" + orderId[0], disposition: "eligible" }));
  return {
    remove(id) { ids = ids.filter(other => other !== id); },
    page: (after, limit) => rows().filter(row => after === null || row.orderId > after).slice(0, limit),
  };
}
function serve(queue, now) {
  const lease = queue.claim(now);
  if (lease) assert.equal(queue.finish(lease, now + 1, { kind: "observed" }), true);
  return lease?.orderId ?? null;
}

for (const limit of [10, 2, 1]) {
  test(`a room reservation for a removed original is released by the ordered scan (page limit ${limit})`, () => fixture(open => {
    const queue = open(), source = journal(["a1", "a2", "a3", "b1"]);
    let now = 0;
    // First full cycle: a1 takes the single room slot and a2 reserves the room.
    for (let wrapped = false; !wrapped; now += 100) wrapped = queue.sweep(source.page, now, limit).wrapped;
    assert.equal(queue.wake("a3", "ra", now), "full");
    source.remove("a2");
    const served = [];
    for (let i = 0; i < 24; i++, now += 100) {
      const id = serve(queue, now);
      if (id) served.push(id);
      queue.sweep(source.page, now, limit);
    }
    // Before the fix the room stayed reserved for a2: a1 and a3 were never read again.
    assert.ok(served.filter(id => id === "a1").length >= 2, served.join(","));
    assert.ok(served.includes("a3"), served.join(","));
    assert.ok(served.includes("b1"));
  }, { maxPending: 4, maxPendingPerRoom: 1 }));
}

test("a retained original keeps its room reservation across pages that do not cover it", () => fixture(open => {
  const queue = open(), source = journal(["a1", "a2", "a3", "b1"]);
  let now = 0;
  for (let wrapped = false; !wrapped; now += 100) wrapped = queue.sweep(source.page, now, 1).wrapped;
  // Free both slots, then scan one page at a time. a2 is still retained.
  assert.deepEqual([serve(queue, now), serve(queue, now + 10)], ["a1", "b1"]);
  now += 100;
  // This page covers only a1, which must not take the slot reserved for a2.
  assert.deepEqual(queue.sweep(source.page, now, 1), {
    examined: 1, queued: 0, coalesced: 0, inactive: 0, terminal: 0, unbound: 0, corrupt: 0,
    roomFull: 0, deferred: 1, globalFull: false, wrapped: false,
  });
  assert.equal(queue.wake("a3", "ra", now), "full");
  now += 100;
  // The next page reads a2 itself and admits it.
  assert.equal(queue.sweep(source.page, now, 1).queued, 1);
  assert.equal(serve(queue, now), "a2");
}, { maxPending: 4, maxPendingPerRoom: 1 }));

test("a reserved original that is read again and still blocked keeps its reservation", () => fixture(open => {
  const queue = open(), source = journal(["a1", "a2", "a3", "b1"]);
  for (let cycle = 0; cycle < 3; cycle++) {
    const report = queue.sweep(source.page, cycle * 100, 10);
    assert.equal(report.wrapped, true);
    // a1 holds the slot, a2 is refused for the room, a1 and a3 wait behind a2.
    if (cycle) assert.deepEqual([report.coalesced, report.roomFull, report.deferred], [1, 1, 2]);
  }
  assert.equal(serve(queue, 300), "a1");
  assert.equal(queue.wake("a3", "ra", 301), "full");
  assert.equal(queue.wake("a1", "ra", 301), "full");
  assert.equal(queue.sweep(source.page, 400, 10).queued, 1);
  assert.deepEqual([serve(queue, 400), serve(queue, 410)], ["b1", "a2"]);
}, { maxPending: 4, maxPendingPerRoom: 1 }));

test("a reservation behind the cursor survives the end of the cycle until the scan passes it again", () => fixture(open => {
  const queue = open(), source = journal(["a1", "b1", "b2", "c1"]);
  // a1 and b1 fill the queue, b2 reserves room rb, c1 is globally blocked.
  const first = queue.sweep(source.page, 0, 10);
  assert.deepEqual([first.queued, first.roomFull, first.globalFull, first.wrapped], [2, 1, true, false]);
  source.remove("b2");
  assert.equal(serve(queue, 0), "a1");
  // The cursor is already past b2. This page admits c1 and ends the cycle
  // without covering b2's place, so nothing has shown that b2 is missing.
  const second = queue.sweep(source.page, 100, 10);
  assert.deepEqual([second.examined, second.queued, second.wrapped], [1, 1, true]);
  assert.equal(serve(queue, 100), "b1");
  assert.equal(queue.wake("b3", "rb", 101), "full");
  // The next cycle passes b2's place, and b1 can be read again.
  const served = [];
  for (let now = 200; now < 1000; now += 100) {
    queue.sweep(source.page, now, 10);
    const id = serve(queue, now);
    if (id) served.push(id);
  }
  assert.ok(served.includes("b1"), served.join(","));
}, { maxPending: 2, maxPendingPerRoom: 1 }));

test("a callback that admits the room-reserved original releases the room reservation", () => fixture(open => {
  const queue = open(), source = journal(["a1", "a2", "a3", "b1"]);
  // a1 takes the single room slot, a2 reserves room ra, a3 waits behind a2.
  const first = queue.sweep(source.page, 0, 10);
  assert.deepEqual([first.queued, first.roomFull, first.deferred, first.wrapped], [2, 1, 1, true]);
  assert.deepEqual([serve(queue, 0), serve(queue, 10)], ["a1", "b1"]);
  // Controls: while a2 holds the reservation, a hint for another original of
  // ra is refused, and a hint for a2 while ra is at its cap leaves it reserved.
  assert.equal(queue.wake("a3", "ra", 20), "full");
  assert.equal(queue.wake("b1", "rb", 20), "queued");
  assert.equal(serve(queue, 20), "b1");
  // A provider callback for a2 fills the freed slot, and a2 is read.
  assert.equal(queue.wake("a2", "ra", 30), "queued");
  assert.equal(serve(queue, 30), "a2");
  assert.equal(queue.stats(40).pending, 0);
  // Room ra is empty and a2 was served. Before the fix the room stayed
  // reserved for a2: this hint was refused, and the next sweep deferred a1
  // and a3 again and queued the already-served a2 a second time.
  assert.equal(queue.wake("a3", "ra", 40), "queued");
  assert.equal(serve(queue, 40), "a3");
  // The next sweep starts a fresh cycle: a1 takes the slot again.
  const next = queue.sweep(source.page, 100, 10);
  assert.deepEqual([next.queued, next.roomFull, next.deferred], [2, 1, 1]);
  assert.deepEqual([serve(queue, 100), serve(queue, 110)], ["b1", "a1"]);
}, { maxPending: 4, maxPendingPerRoom: 1 }));
test("a callback that admits the globally reserved original releases the global reservation", () => fixture(open => {
  const queue = open(), source = journal(["a1", "b1", "c1"]);
  // a1 and b1 fill the queue; c1 is globally blocked and reserves admission.
  const first = queue.sweep(source.page, 0, 10);
  assert.deepEqual([first.queued, first.globalFull, first.wrapped], [2, true, false]);
  // While the queue is still full the reserved original itself is refused,
  // and so is a hint for another original.
  assert.equal(queue.wake("c1", "rc", 1), "full");
  assert.equal(queue.wake("d1", "rd", 1), "full");
  assert.equal(serve(queue, 2), "a1");
  // The freed slot is c1's: another original cannot steal it, but a provider
  // callback for c1 itself fills it, as with a room reservation.
  assert.equal(queue.wake("d1", "rd", 3), "full");
  assert.equal(queue.wake("c1", "rc", 3), "queued");
  assert.deepEqual([serve(queue, 12), serve(queue, 22)], ["b1", "c1"]);
  // Before the fix the callback for c1 was refused until the next sweep,
  // and admitting it left the global reservation refusing later callbacks.
  assert.equal(queue.wake("d1", "rd", 24), "queued");
  assert.equal(serve(queue, 32), "d1");
  assert.equal(queue.stats(40).pending, 0);
}, { maxPending: 2, maxPendingPerRoom: 2 }));
test("a corrupt gate next_at is rejected", () => fixture((open, dir) => {
  const queue = open();
  queue.wake("a", "r", 0);
  const db = new DatabaseSync(join(dir, "queue.db"));
  db.exec("UPDATE bull_obs_gate SET next_at='corrupt' WHERE id=1");
  db.close();
  assert.throws(() => queue.claim(0), /Corrupt Bull observation gate/);
  assert.throws(() => queue.nextWakeAt(0), /Corrupt Bull observation gate/);
}));
test("a corrupt gate sequence is rejected", () => fixture((open, dir) => {
  const queue = open();
  queue.wake("a", "r", 0);
  const db = new DatabaseSync(join(dir, "queue.db"));
  db.exec("UPDATE bull_obs_gate SET sequence='corrupt' WHERE id=1");
  db.close();
  assert.throws(() => queue.claim(0), /Corrupt Bull observation gate/);
  assert.throws(() => queue.nextWakeAt(0), /Corrupt Bull observation gate/);
}));
