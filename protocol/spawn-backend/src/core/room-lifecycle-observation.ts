import { assert, rows, type SqlLike } from "../common";
import type { RoomWorkspace } from "../room-contracts";
import type { CoreSessionBinding } from "../session-fence";
import type { RoomPower } from "./room-lifecycle-contracts";

export const initialGeneration = 1;
export function exists(sql: SqlLike, name: string) {
  return (
    rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
      .length > 0
  );
}

// A missing row means a pre-lifecycle running room. Reads must never provision
// a room, issue a lease, migrate a caller's state or trigger funding recovery.
export function power(sql: SqlLike, room: string) {
  if (!exists(sql, "room_lifecycle")) return undefined;
  const row = rows<RoomPower>(
    sql,
    "SELECT state,power_generation,lease_generation,skill_snapshot_hash FROM room_lifecycle WHERE room_id=?",
    room,
  )[0];
  if (!row) return undefined;
  assert(
    (row.state === "running" || row.state === "stopping" ||
      row.state === "off" || row.state === "restarting") &&
      Number.isSafeInteger(row.power_generation) &&
      row.power_generation >= initialGeneration &&
      Number.isSafeInteger(row.lease_generation) &&
      row.lease_generation >= initialGeneration &&
      typeof row.skill_snapshot_hash === "string" &&
      /^sha256:[a-f0-9]{64}$/.test(row.skill_snapshot_hash),
    "ROOM_LIFECYCLE_CORRUPT",
    500,
  );
  return row;
}

export function roomLeaseCurrent(sql: SqlLike, room: string, lease?: number) {
  const current = power(sql, room);
  return (
    (!current || current.state === "running") &&
    (lease === undefined ||
      lease === (current?.lease_generation ?? initialGeneration))
  );
}

export function requireRoomCapacity(
  sql: SqlLike,
  room: string,
  lease?: number,
) {
  const current = power(sql, room);
  assert(!current || current.state === "running", "ROOM_POWERED_OFF", 409);
  const generation = current?.lease_generation ?? initialGeneration;
  assert(lease === undefined || lease === generation, "ROOM_LEASE_STALE", 409);
  return generation;
}

// Used by both serving and observational paths. Do not construct a RoomStore
// for an existing-only read: its constructor may provision schema.
export function readOwnedPrivateRoom(
  sql: SqlLike,
  session: CoreSessionBinding,
  id: string,
) {
  const [row] = rows<{ owner: string; project: string; body: string }>(
    sql,
    "SELECT owner,project,body FROM room_workspaces WHERE room_id=?",
    id,
  );
  assert(row, "ROOM_NOT_OWNER", 403);
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.body);
  } catch {
    parsed = null;
  }
  assert(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    "ROOM_WORKSPACE_CORRUPT",
    500,
  );
  const room = parsed as RoomWorkspace & {
    is_canonical_platform_room?: boolean;
  };
  const seeded =
    exists(sql, "platform_room_seed_identities") &&
    rows(
      sql,
      "SELECT 1 FROM platform_room_seed_identities WHERE room_id=? LIMIT 1",
      id,
    ).length > 0;
  assert(
    room.visibility === "private" &&
      !room.is_canonical_platform_room &&
      !seeded,
    "ROOM_PUBLIC_LIFECYCLE_FORBIDDEN",
    403,
  );
  // Native room bodies have project_id; the authoritative owner is a separate
  // column. Fail closed on any disagreement, including a denormalized owner.
  assert(
    row.owner === session.scope.owner_id &&
      row.project === session.scope.project_id &&
      room.room_id === id &&
      room.project_id === row.project &&
      (room.owner_id === undefined || room.owner_id === row.owner),
    "ROOM_NOT_OWNER",
    403,
  );
  return room;
}
