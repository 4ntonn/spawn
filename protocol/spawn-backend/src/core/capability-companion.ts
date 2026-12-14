import { z } from "zod";
import { assert, rows, type SqlLike } from "../common";
import type { Principal } from "../contracts";
import type { CapabilityCompanionRoomPort as RoomStore, CapabilityCompanionWorkspacePort as WorkspaceStore } from "./capability-workspace-ports";
import { seededCapability } from "./room-custodian";

const declaration = z.strictObject({
  visibility: z.literal("public"),
  capability_manifest_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

// T01 rooms are private forever. Only a current owner with a trusted campus
// receipt may create an independent, initially closed public service room.
// This uses only catalogue fields, never the backing room, its ID or content.
export function createCapabilityCompanion(
  sql: SqlLike,
  workspace: WorkspaceStore,
  rooms: RoomStore,
  key: string,
  body: unknown,
) {
  workspace.assertSqlAuthority(sql);
  rooms.assertDiscoveryScope(workspace);
  const input = declaration.safeParse(body);
  assert(input.success, "INVALID_CAPABILITY_DECLARATION", 422);
  const digest = input.data.capability_manifest_sha256;
  const owner = workspace.principal;
  return workspace.command("POST /rooms", key, input.data, () => {
    const manifest = seededCapability(sql, owner, digest);
    assert(manifest, "CAPABILITY_SEED_REQUIRED", 403);
    sql.exec(`CREATE TABLE IF NOT EXISTS capability_companions(
      room TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL,
      manifest TEXT NOT NULL, UNIQUE(owner,project,manifest))`);
    assert(
      !rows(
        sql,
        "SELECT 1 FROM capability_companions WHERE owner=? AND project=? AND manifest=?",
        owner.owner_id,
        owner.project_id,
        digest,
      ).length,
      "CAPABILITY_ALREADY_BOUND",
      409,
    );
    const service = manifest.services[0];
    const room = rooms.create({
      kind: manifest.archetype,
      visibility: "public",
      name: manifest.room_id,
      description: service.title,
      brief: service.required_inputs_schema.properties.brief.description,
    });
    sql.exec(
      "INSERT INTO capability_companions VALUES(?,?,?,?)",
      room.room_id,
      owner.owner_id,
      owner.project_id,
      digest,
    );
    return room;
  });
}

// Only called after verifying current public visibility and eligibility.
// No inherited portfolio, run permissions, agents, or charge authority.
export function capabilityCompanion(
  sql: SqlLike,
  owner: Principal,
  roomId: string,
) {
  if (
    !rows(
      sql,
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='capability_companions'",
    ).length
  )
    return null;
  const [entry] = rows<{ manifest: string; kind: string }>(
    sql,
    `SELECT c.manifest, json_extract(w.body,'$.kind') AS kind FROM capability_companions c
     JOIN room_workspaces w ON w.room_id=c.room AND w.owner=c.owner AND w.project=c.project
     WHERE c.room=? AND c.owner=? AND c.project=? AND json_extract(w.body,'$.visibility')='public'
     AND json_type(w.body,'$.privacy') IS NULL AND json_type(w.body,'$.workspace_access_policy') IS NULL`,
    roomId,
    owner.owner_id,
    owner.project_id,
  );
  if (!entry) return null;
  const manifest = seededCapability(sql, owner, entry.manifest);
  assert(
    manifest && manifest.archetype === entry.kind,
    "CAPABILITY_BINDING_STALE",
    409,
  );
  return {
    room_id: roomId,
    manifest_sha256: manifest.manifest_sha256,
    portfolio: [],
  };
}
