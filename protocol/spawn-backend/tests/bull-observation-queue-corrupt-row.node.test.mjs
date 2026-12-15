import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BullObservationQueue } from "../src/external-work/bull-observation-queue.ts";

test("a queue or parked row due before it first arrived is corrupt", () => {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (query, ...params) => db.prepare(query).all(...params) };
  const tx = (run) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const queue = new BullObservationQueue(sql, tx, {
    spacingMs: 10,
    leaseMs: 50,
    retryMs: 20,
    maxPending: 10,
    maxPendingPerRoom: 10,
  });
  assert.equal(queue.wake("a", "r", 100), "queued");
  db.prepare("UPDATE bull_obs_queue SET due_at=99 WHERE order_id='a'").run();
  assert.throws(() => queue.wake("a", "r", 100), /Corrupt Bull observation row/);
  assert.throws(() => queue.claim(100), /Corrupt Bull observation row/);
  db.prepare("UPDATE bull_obs_queue SET due_at=100 WHERE order_id='a'").run();
  assert.equal(queue.claim(100).orderId, "a");
  db.prepare(
    "INSERT INTO bull_obs_parked(order_id,room_id,first_at,due_at) VALUES('b','r',200,150)",
  ).run();
  assert.throws(() => queue.wake("b", "r", 200), /Corrupt Bull observation row/);
  db.prepare("UPDATE bull_obs_parked SET due_at=200 WHERE order_id='b'").run();
  assert.equal(queue.wake("b", "r", 200), "coalesced");
});
