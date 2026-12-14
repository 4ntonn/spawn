import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { SqlLike } from "../src/common";
import type { PrivateBayRoomPort as RoomStore, CapabilityWorkspacePort as WorkspaceStore } from "../src/core/capability-workspace-ports";
import type { CoreSessionBinding } from "../src/session-fence";
import { DomainError } from "../src/common";
import { privateBayInput } from "../src/core/private-bay";
import { privateBayWorkspace } from "../src/core/private-bay-workspace";

// Exercise the synchronous adapter against SQLite, not a provider or real session.
// private-bay-integration.test.ts covers the real exported lifecycle, catalogue
// and session boundaries without a hosted Worker dependency.
const source = vi.hoisted(() => ({ room_id: "SAMPLE-01", campus_id: "C03", manifest_sha256: "a".repeat(64) }));
const boundary = vi.hoisted(() => ({
  current: true, lease: 1, insideSession: false, refuse: new Map<string, Error>(),
}));
vi.mock("../src/core/room-fork-manifest", () => ({ resolveForkManifest: () => source }));
vi.mock("../src/core/room-lifecycle", () => ({
  ownedPrivateRoom: (_sql: SqlLike, rooms: RoomStore, _session: CoreSessionBinding, id: string) => {
    const refusal = boundary.refuse.get(id);
    if (refusal) throw refusal;
    return rooms.get(id);
  },
  roomLeaseCurrent: () => boundary.current,
  requireRoomCapacity: () => boundary.lease,
}));

it("reads only explicitly running, current catalogue clones and commits within the session transaction", () => {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec: <T>(query: string, ...args: unknown[]) => db.prepare(query).all(...args as SQLInputValue[]) as T[],
  };
  const scope = { owner_id: "owner_test", project_id: "project_test" };
  const binding = { scope } as CoreSessionBinding;
  const assertSqlAuthority = (authority: SqlLike) => expect(authority).toBe(sql);
  const room = {
    ...scope, room_id: "room_" + "d".repeat(32), name: "Archive", revision: 4, visibility: "private",
    privacy: { engine: "rings" }, campus_id: source.campus_id, cloned_from_room_id: source.room_id,
    cloned_from_manifest_sha256: source.manifest_sha256,
  };
  const rooms = {
    assertSqlAuthority,
    list: () => [room],
    get(id: string) {
      expect(boundary.insideSession).toBe(true);
      expect(id).toBe(room.room_id);
      return room;
    },
  } as unknown as RoomStore;
  const workspace = {
    assertSqlAuthority,
    readWithSession(session: unknown, read: () => unknown) {
      expect(session).toBe(binding);
      boundary.insideSession = true;
      db.exec("BEGIN");
      try {
        const result = read();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      } finally {
        boundary.insideSession = false;
      }
    },
    command(_route: string, _key: string, _body: unknown, write: () => unknown) {
      expect(boundary.insideSession).toBe(true);
      expect(write()).toEqual({ committed: true });
    },
  } as unknown as WorkspaceStore;
  const observe = () => privateBayWorkspace(sql, workspace, rooms, binding, privateBayInput("GET", "", null));
  try {
    expect(observe().rooms).toEqual([]);
    db.exec("CREATE TABLE room_lifecycle(room_id TEXT, state TEXT)");
    expect(observe().rooms).toEqual([]);
    db.prepare("INSERT INTO room_lifecycle VALUES (?, 'running')").run(room.room_id);
    const current = observe();
    expect(current.rooms).toEqual([{
      room_id: room.room_id, name: "Archive", revision: 4, generation: 0, campus: source.campus_id, state: "available",
    }]);
    const request = privateBayInput("POST", "fixture-command", {
      room_id: room.room_id, expected_revision: 4, expected_generation: 0, layout: current.layout, eligibility: current.eligibility, action: "mount",
    });
    const after = privateBayWorkspace(sql, workspace, rooms, binding, request);
    expect(after.rooms[0]).toMatchObject({ state: "mounted", slot: "C03-P01", generation: 1 });
    expect(observe()).toEqual(after);
    boundary.current = false;
    expect(observe().rooms).toEqual([]);
    boundary.current = true;
    boundary.lease++;
    expect(observe().rooms[0]).toMatchObject({ state: "available", generation: 1 });
    room.cloned_from_manifest_sha256 = "b".repeat(64);
    expect(observe().rooms).toEqual([]);
  } finally {
    db.close();
  }
});

it("leaves out a room that fails the ownership check instead of hiding the owner's other bays", () => {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec: <T>(query: string, ...args: unknown[]) => db.prepare(query).all(...args as SQLInputValue[]) as T[],
  };
  const scope = { owner_id: "owner_test", project_id: "project_test" };
  const binding = { scope } as CoreSessionBinding;
  const make = (id: string, name: string) => ({
    ...scope, room_id: "room_" + id.repeat(32), name, revision: 1, visibility: "private",
    privacy: { engine: "rings" }, campus_id: source.campus_id, cloned_from_room_id: source.room_id,
    cloned_from_manifest_sha256: source.manifest_sha256,
  });
  const good = make("e", "Kept");
  const bad = make("f", "Inconsistent");
  const all = [bad, good];
  const rooms = {
    assertSqlAuthority: () => undefined,
    list: () => all,
    get: (id: string) => all.find(room => room.room_id === id),
  } as unknown as RoomStore;
  const workspace = {
    assertSqlAuthority: () => undefined,
    readWithSession: (_session: unknown, read: () => unknown) => read(),
    command: (_route: string, _key: string, _body: unknown, write: () => unknown) => write(),
  } as unknown as WorkspaceStore;
  const observe = () => privateBayWorkspace(sql, workspace, rooms, binding, privateBayInput("GET", "", null));
  try {
    db.exec("CREATE TABLE room_lifecycle(room_id TEXT, state TEXT)");
    for (const room of all) db.prepare("INSERT INTO room_lifecycle VALUES (?, 'running')").run(room.room_id);
    for (const code of ["ROOM_NOT_OWNER", "ROOM_PUBLIC_LIFECYCLE_FORBIDDEN"]) {
      boundary.refuse.set(bad.room_id, new DomainError(code, 403));
      expect(observe().rooms.map(room => room.room_id)).toEqual([good.room_id]);
      const mount = (target: typeof good) => privateBayWorkspace(sql, workspace, rooms, binding, privateBayInput("POST", "k-" + code + target.name, {
        action: "mount", room_id: target.room_id, expected_revision: 1, expected_generation: 0,
        layout: observe().layout, eligibility: observe().eligibility,
      }));
      expect(() => mount(bad)).toThrow("PRIVATE_BAY_UNAVAILABLE");
      if (code === "ROOM_NOT_OWNER") expect(mount(good).rooms).toMatchObject([{ room_id: good.room_id, state: "mounted" }]);
    }
    boundary.refuse.set(bad.room_id, new DomainError("STORAGE_UNAVAILABLE", 503));
    expect(observe).toThrow("STORAGE_UNAVAILABLE");
    boundary.refuse.set(bad.room_id, new Error("unexpected"));
    expect(observe).toThrow("unexpected");
  } finally {
    boundary.refuse.clear();
    db.close();
  }
});
