import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash, type SqlLike } from "../src/common";
import {
  privateBayInput,
  privateBayRequest,
  type BayAuthority,
  type BayRoom,
} from "../src/core/private-bay";
import { privateBayEligibility, privateBayLayout, privateBaySlots } from "../../src/features/backrooms/privateBaySlots";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function room(index: number, campus = "C01"): BayRoom {
  return {
    room_id: "room_" + index.toString(16).padStart(32, "0"),
    name: "Synthetic room " + index,
    revision: 2,
    campus,
    manifest: "a".repeat(64),
    lease: 1,
  };
}

function fixture(filename = ":memory:") {
  const db = new DatabaseSync(filename);
  databases.push(db);
  const sql: SqlLike = {
    exec: <T>(query: string, ...args: unknown[]) => db.prepare(query).all(...args as SQLInputValue[]) as T[],
  };
  db.exec("CREATE TABLE IF NOT EXISTS commands(route, key, input, PRIMARY KEY(route,key))");
  const authority: BayAuthority = {
    owner_id: "owner_fixture",
    project_id: "project_fixture",
    rooms: [room(1), room(2)],
    command(route, key, input, write) {
      const prior = db.prepare("SELECT input FROM commands WHERE route=? AND key=?").get(route, key);
      if (prior) {
        if (prior.input !== hash(input)) throw Error("IDEMPOTENCY_CONFLICT");
        return;
      }
      write();
      db.prepare("INSERT INTO commands VALUES (?,?,?)").run(route, key, hash(input));
    },
  };
  const observe = () => privateBayRequest(sql, authority, privateBayInput("GET", "", null));
  function change(target: BayRoom, action: "mount" | "remove", generation: number, key: string) {
    const request = privateBayInput("POST", key, {
      action,
      room_id: target.room_id,
      expected_revision: target.revision,
      expected_generation: generation,
      layout: privateBayLayout,
      eligibility: privateBayEligibility,
    });
    db.exec("BEGIN");
    try {
      const response = privateBayRequest(sql, authority, request);
      db.exec("COMMIT");
      return response;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return { db, authority, observe, change };
}

it("observes without creating tables, exposing provider details or assigning a room", () => {
  const { db, observe } = fixture();
  const snapshot = observe();
  expect(snapshot.rooms).toEqual([1, 2].map(id => ({
    room_id: room(id).room_id, name: room(id).name, revision: 2, campus: "C01", generation: 0, state: "available",
  })));
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([{ name: "commands" }]);
});

it("mounts once, preserves the choice across reads and fences stale removes and replays", () => {
  const { observe, change } = fixture();
  const first = change(room(1), "mount", 0, "a");
  expect(first.rooms[0]).toMatchObject({ generation: 1, state: "mounted", slot: "C01-P05" });
  expect(change(room(1), "mount", 0, "a")).toEqual(first);
  expect(change(room(1), "mount", 1, "b")).toEqual(first);
  expect(() => change(room(1), "remove", 0, "c")).toThrow("PRIVATE_BAY_STALE");
  const second = change(room(2), "mount", 0, "d");
  expect(second.rooms[1]).toMatchObject({ state: "mounted", slot: "C01-P07" });
  expect(observe()).toEqual(second);
  const removed = change(room(1), "remove", 1, "e");
  expect(removed.rooms[0]).toMatchObject({ state: "available", generation: 2 });
  expect(removed.rooms[0]).not.toHaveProperty("slot");
  expect(change(room(1), "mount", 0, "a")).toEqual(removed);
  expect(() => change(room(1), "mount", 2, "e")).toThrow("IDEMPOTENCY_CONFLICT");
  expect(observe()).toEqual(removed);
});

it("releases stale occupancy on a revision, lease, source, campus or authority change", () => {
  for (const changeAuthority of [{ revision: 3 }, { lease: 2 }, { manifest: "b".repeat(64) }, { campus: "C04" }, null]) {
    const { authority, observe, change } = fixture();
    change(room(1), "mount", 0, "a");
    if (changeAuthority) Object.assign(authority.rooms[0], changeAuthority);
    else authority.rooms.shift();
    expect(observe().rooms.some(r => r.state === "mounted")).toBe(false);
    const next = change(room(2), "mount", 0, "b");
    expect(next.rooms.at(-1)).toMatchObject({ state: "mounted", slot: "C01-P05" });
    if (!changeAuthority) expect(() => change(room(1), "mount", 0, "a")).toThrow("PRIVATE_BAY_UNAVAILABLE");
  }
});

it("keeps project and owner overlays independent", () => {
  const { authority, observe, change } = fixture();
  const original = change(room(1), "mount", 0, "a");
  authority.project_id = "other_project";
  expect(observe().rooms.every(r => r.state === "available")).toBe(true);
  change(room(2), "mount", 0, "b");
  authority.project_id = "project_fixture";
  authority.owner_id = "other_owner";
  expect(observe().rooms.every(r => r.state === "available")).toBe(true);
  authority.owner_id = "owner_fixture";
  expect(observe()).toEqual(original);
});

it("caps each campus at its reviewed transforms without implicit reassignment or overflow", () => {
  for (let i = 1; i <= 11; i++) {
    const campus = "C" + String(i).padStart(2, "0");
    const slots = privateBaySlots(campus);
    const { authority, observe, change } = fixture();
    authority.rooms = Array.from({ length: slots.length + 1 }, (_, n) => room(n, campus));
    slots.forEach((slot, n) => {
      const result = change(authority.rooms[n], "mount", 0, "a" + n);
      expect(result.rooms[n]).toMatchObject({ state: "mounted", slot });
    });
    const full = observe();
    expect(full.rooms.at(-1)?.state).toBe("full");
    expect(() => change(authority.rooms.at(-1)!, "mount", 0, "full")).toThrow("PRIVATE_BAY_FULL");
    expect(observe()).toEqual(full);
    change(authority.rooms[0], "remove", 1, "remove");
    expect(change(authority.rooms.at(-1)!, "mount", 0, "retry").rooms.at(-1)).toMatchObject({ slot: slots[0] });
  }
});

it("takes only revision-bound intents, never a slot, transform, scope or layout override", () => {
  const input = { action: "mount", room_id: room(1).room_id, expected_revision: 2, expected_generation: 0, layout: privateBayLayout, eligibility: privateBayEligibility };
  for (const extra of [{ slot: "C02-P01" }, { matrix: [] }, { owner_id: "x" }, { layout: "other" }, { expected_generation: -1 }])
    expect(() => privateBayInput("POST", "a", { ...input, ...extra })).toThrow();
  expect(() => privateBayInput("POST", "", input)).toThrow();
  expect(() => privateBayInput("PATCH", "key", input)).toThrow();
  const { change } = fixture();
  expect(() => change({ ...room(1), revision: 4 }, "mount", 0, "a")).toThrow("PRIVATE_BAY_STALE");
});

it("persists the same assignment and removal tombstone across database restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-bays-"));
  try {
    const file = join(dir, "workspace.db");
    const first = fixture(file);
    const before = first.change(room(1), "mount", 0, "first");
    databases.pop()!.close();
    const resumed = fixture(file);
    expect(resumed.observe()).toEqual(before);
    const removed = resumed.change(room(1), "remove", 1, "second");
    databases.pop()!.close();
    expect(fixture(file).change(room(1), "mount", 0, "first")).toEqual(removed);
  } finally {
    for (const db of databases.splice(0)) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rolls back slot changes when saving the command receipt fails", () => {
  const { db, observe, change } = fixture();
  const before = change(room(1), "mount", 0, "initial");
  db.exec("CREATE TRIGGER hold BEFORE INSERT ON commands BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END");
  expect(() => change(room(1), "remove", 1, "second")).toThrow("receipt unavailable");
  expect(observe()).toEqual(before);
});

it("requires the current placement policy even with the same physical layout", () => {
  const command = {
    action: "mount", room_id: room(1).room_id, expected_revision: 2, expected_generation: 0, layout: privateBayLayout,
  };
  for (const eligibility of [undefined, "earlier-policy"])
    expect(() => privateBayInput("POST", "fixture-key", { ...command, eligibility })).toThrow("PRIVATE_BAY_VERSION_CHANGED");
});
