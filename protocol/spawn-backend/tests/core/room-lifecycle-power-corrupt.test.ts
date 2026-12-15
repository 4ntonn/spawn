import { describe, expect, it } from "vitest";
import {
  requireRoomCapacity,
  roomLeaseCurrent,
} from "../../src/core/room-lifecycle-observation";
import { TestSql } from "../sql";

describe("stored room power rows", () => {
  it("refuses a generation or state the lifecycle writer cannot have written", () => {
    const sql = new TestSql();
    sql.exec(
      "CREATE TABLE room_lifecycle(room_id TEXT PRIMARY KEY,state TEXT NOT NULL,power_generation INTEGER NOT NULL,lease_generation INTEGER NOT NULL,skill_snapshot_hash TEXT NOT NULL)",
    );
    const hash = "sha256:" + "a".repeat(64);
    sql.exec(
      "INSERT INTO room_lifecycle VALUES('room_a','running',1,0,?)",
      hash,
    );
    expect(() => requireRoomCapacity(sql, "room_a")).toThrow(
      "ROOM_LIFECYCLE_CORRUPT",
    );
    sql.exec("UPDATE room_lifecycle SET lease_generation=1");
    expect(requireRoomCapacity(sql, "room_a")).toBe(1);
    expect(roomLeaseCurrent(sql, "room_a", 1)).toBe(true);
    sql.exec("UPDATE room_lifecycle SET state='bogus'");
    expect(() => requireRoomCapacity(sql, "room_a")).toThrow(
      "ROOM_LIFECYCLE_CORRUPT",
    );
    sql.exec(
      "UPDATE room_lifecycle SET state='running',skill_snapshot_hash='bogus'",
    );
    expect(() => requireRoomCapacity(sql, "room_a")).toThrow(
      "ROOM_LIFECYCLE_CORRUPT",
    );
  });
});
