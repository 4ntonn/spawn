import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BullProviderRateGate } from "../src/external-work/bull-provider-rate.ts";

test("a planner demand seen before it joined is a corrupt row", () => {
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
  const gate = new BullProviderRateGate(sql, tx, {
    maxWaitingRooms: 4,
    demandTtlMs: 600_000,
    claimWindowMs: 60_000,
  });
  db.prepare(
    "INSERT INTO bull_planner_demand(room_id,joined_at,seen_at,claim_until) VALUES(?,?,?,NULL)",
  ).run("room-a", 2_000_000, 1_000_000);
  assert.throws(
    () => gate.reserve("planner", 2_000_000, "room-b"),
    /Corrupt Bull provider rate row/,
  );
  db.prepare("UPDATE bull_planner_demand SET seen_at=joined_at").run();
  assert.throws(
    () => gate.reserve("planner", 2_000_000, "room-b"),
    (error) => error?.reason === "wait_turn",
  );
});
