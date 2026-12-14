import { afterEach, expect, it } from "vitest";
import catalogue from "../../catalogue/backroom-manifests.v1.json";
import { assert, hash, rows, type SqlLike } from "../src/common";
import type { RoomWorkspace } from "../src/room-contracts";
import { WorkspaceSessionFence, type CoreSessionBinding } from "../src/session-fence";
import { parseBackroomCatalogue } from "../src/core/platform-room-seed-manifest";
import { privateBayInput } from "../src/core/private-bay";
import { privateBayWorkspace } from "../src/core/private-bay-workspace";
import { TestSql } from "./sql";

const databases: TestSql[] = [];
afterEach(() => databases.splice(0).forEach(sql => sql.db.close()));

function fixture() {
  const sql = new TestSql(); databases.push(sql);
  const scope = { owner_id: "fixture_bay_owner", project_id: "fixture_bay_project" };
  const now = Date.now();
  const binding: CoreSessionBinding = { session_ref: "fixture_bay_session", session_epoch: 1,
    scope, expires_at_ms: now + 60_000 };
  const fence = new WorkspaceSessionFence(sql);
  fence.install({ enrollment_version: "spawn.session-enrollment.v1", activation_id: "fixture_bay_activation",
    binding }, scope, now);
  const manifest = parseBackroomCatalogue(catalogue).manifests.find(m => m.campus_id === "C03")!;
  const room = { room_id: "room_" + "7".repeat(32), ...scope, name: "Private fixture", revision: 3,
    visibility: "private", privacy: { engine: "rings" }, campus_id: manifest.campus_id,
    cloned_from_room_id: manifest.room_id, cloned_from_manifest_sha256: manifest.manifest_sha256 };
  sql.exec("CREATE TABLE room_workspaces(room_id TEXT PRIMARY KEY,owner TEXT,project TEXT,body TEXT)");
  sql.exec("INSERT INTO room_workspaces VALUES(?,?,?,?)", room.room_id, scope.owner_id, scope.project_id, JSON.stringify(room));
  sql.exec("CREATE TABLE room_lifecycle(room_id TEXT PRIMARY KEY,state TEXT,power_generation INTEGER,lease_generation INTEGER,skill_snapshot_hash TEXT)");
  sql.exec("CREATE TABLE commands(route TEXT,key TEXT,body_hash TEXT,result TEXT,PRIMARY KEY(route,key))");
  const assertSqlAuthority = (authority: SqlLike) => assert(authority === sql, "WORKSPACE_SQL_SCOPE_MISMATCH", 403);
  const rooms = {
    assertSqlAuthority,
    get: (id: string): RoomWorkspace => JSON.parse(rows<{ body: string }>(sql,
      "SELECT body FROM room_workspaces WHERE room_id=?", id)[0].body),
    list: (): RoomWorkspace[] => rows<{ body: string }>(sql, "SELECT body FROM room_workspaces").map(row => JSON.parse(row.body)),
  };
  const workspace = {
    assertSqlAuthority,
    readWithSession: <T>(session: CoreSessionBinding, read: () => T) => sql.transaction(() => {
      fence.assertCurrent(session, scope, now);
      const result = read();
      fence.assertCurrent(session, scope, now);
      return result;
    }),
    command: <T>(route: string, key: string, input: unknown, write: () => T): T => {
      const prior = rows<{ body_hash: string; result: string }>(sql, "SELECT * FROM commands WHERE route=? AND key=?", route, key)[0];
      if (prior) { assert(prior.body_hash === hash(input), "IDEMPOTENCY_KEY_REUSED", 409); return JSON.parse(prior.result); }
      const result = write();
      sql.exec("INSERT INTO commands VALUES(?,?,?,?)", route, key, hash(input), JSON.stringify(result));
      return result;
    },
  };
  const observe = () => privateBayWorkspace(sql, workspace, rooms, binding, privateBayInput("GET", "", null));
  return { sql, scope, binding, fence, room, rooms, workspace, observe,
    run: () => sql.exec("INSERT INTO room_lifecycle VALUES(?,'running',1,1,?)", room.room_id, "sha256:" + "a".repeat(64)) };
}

it("composes actual public catalogue, lifecycle and session fences for private bay mounting and lease invalidation", () => {
  const f = fixture();
  expect(f.observe().rooms).toEqual([]);
  expect(rows(f.sql, "SELECT * FROM commands")).toEqual([]);
  f.run();
  const before = f.observe();
  expect(before.rooms).toMatchObject([{ room_id: f.room.room_id, state: "available", generation: 0 }]);
  const mount = privateBayInput("POST", "fixture-mount", { action: "mount", room_id: f.room.room_id,
    expected_revision: 3, expected_generation: 0, layout: before.layout, eligibility: before.eligibility });
  const mounted = privateBayWorkspace(f.sql, f.workspace, f.rooms, f.binding, mount);
  expect(mounted.rooms).toMatchObject([{ room_id: f.room.room_id, state: "mounted", slot: "C03-P01", generation: 1 }]);
  expect(privateBayWorkspace(f.sql, f.workspace, f.rooms, f.binding, mount)).toEqual(mounted);
  expect(rows(f.sql, "SELECT * FROM commands")).toHaveLength(1);
  f.sql.exec("UPDATE room_lifecycle SET lease_generation=2");
  expect(f.observe().rooms).toMatchObject([{ state: "available", generation: 1 }]);
  f.sql.exec("UPDATE room_lifecycle SET state='off'");
  expect(f.observe().rooms).toEqual([]);
});

it("rejects revoked sessions and omits foreign or substituted room bindings using real ownership checks", () => {
  const f = fixture(); f.run();
  f.sql.exec("UPDATE room_workspaces SET owner='foreign_owner'");
  expect(f.observe().rooms).toEqual([]);
  f.sql.exec("UPDATE room_workspaces SET owner=?", f.scope.owner_id);
  f.room.cloned_from_manifest_sha256 = "b".repeat(64);
  f.sql.exec("UPDATE room_workspaces SET body=?", JSON.stringify(f.room));
  expect(f.observe().rooms).toEqual([]);
  f.fence.revoke({ revocation_version: "spawn.session-revocation.v1", revocation_id: "fixture_bay_revocation",
    binding: f.binding, successor_epoch: 2 }, f.scope);
  expect(f.observe).toThrow();
  expect(rows(f.sql, "SELECT * FROM commands")).toEqual([]);
});
