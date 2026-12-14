import { describe, expect, it } from "vitest";
import {
  power,
  readOwnedPrivateRoom,
  requireRoomCapacity,
} from "../../src/core/room-lifecycle-observation";

const validPower = {
  state: "running",
  power_generation: 1,
  lease_generation: 2,
  skill_snapshot_hash: "sha256:" + "a".repeat(64),
};

function sqlWith(powerRow: unknown, body = "{}") {
  return {
    exec(query: string, ...params: unknown[]) {
      if (query.includes("sqlite_master"))
        return params[0] === "room_lifecycle" && powerRow ? [{ one: 1 }] : [];
      if (query.includes("FROM room_lifecycle"))
        return powerRow ? [powerRow] : [];
      if (query.includes("FROM room_workspaces"))
        return [{ owner: "owner", project: "project", body }];
      return [];
    },
  } as never;
}

const session = {
  scope: { owner_id: "owner", project_id: "project" },
} as never;

describe("room lifecycle observation corruption", () => {
  it("accepts a well-formed retained power row", () => {
    expect(power(sqlWith(validPower), "room")).toEqual(validPower);
    expect(requireRoomCapacity(sqlWith(validPower), "room", 2)).toBe(2);
  });

  it("refuses a corrupt retained power row as typed corruption", () => {
    for (const row of [
      { ...validPower, state: "RUNNING" },
      { ...validPower, power_generation: 0 },
      { ...validPower, lease_generation: "2" },
      { ...validPower, lease_generation: 1.5 },
      { ...validPower, skill_snapshot_hash: "not-a-hash" },
    ]) {
      expect(() => power(sqlWith(row), "room")).toThrow(
        "ROOM_LIFECYCLE_CORRUPT",
      );
      expect(() => requireRoomCapacity(sqlWith(row), "room")).toThrow(
        "ROOM_LIFECYCLE_CORRUPT",
      );
    }
  });

  it("refuses a corrupt retained room body as typed corruption", () => {
    for (const body of ["{not json", "null", "[]", '"text"']) {
      expect(() =>
        readOwnedPrivateRoom(sqlWith(null, body), session, "room"),
      ).toThrow("ROOM_WORKSPACE_CORRUPT");
    }
  });
});
