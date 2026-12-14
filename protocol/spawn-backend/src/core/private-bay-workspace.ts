import { privateBaySlots } from "../../../src/features/backrooms/privateBaySlots";
import { DomainError, rows, type SqlLike } from "../common";
import type { PrivateBayRoomPort as RoomStore, CapabilityWorkspacePort as WorkspaceStore } from "./capability-workspace-ports";
import type { CoreSessionBinding } from "../session-fence";
import { privateBayRequest, type BayRoom, type PrivateBayCommand } from "./private-bay";
import { resolveForkManifest } from "./room-fork-manifest";
import { ownedPrivateRoom, requireRoomCapacity, roomLeaseCurrent } from "./room-lifecycle";

// One room that fails the ownership check is left out, not allowed to hide the
// owner's other bays. Any other failure still aborts the request.
function ownedRoom(...args: Parameters<typeof ownedPrivateRoom>) {
  try {
    return ownedPrivateRoom(...args);
  } catch (error) {
    if (error instanceof DomainError && error.status === 403) return null;
    throw error;
  }
}

export function privateBayWorkspace(
  sql: SqlLike,
  workspace: WorkspaceStore,
  rooms: RoomStore,
  binding: CoreSessionBinding,
  command: PrivateBayCommand,
) {
  workspace.assertSqlAuthority(sql);
  rooms.assertSqlAuthority(sql);
  return workspace.readWithSession(binding, () => {
    const { owner_id, project_id } = binding.scope;
    const eligible: BayRoom[] = [];
    // T06 clones always have an explicit lifecycle row. The legacy default of
    // "running" when the table or row is absent is not an admission to T13.
    const installed = rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_lifecycle'");
    const running = new Set(installed.length
      ? rows<{ room_id: string }>(sql, "SELECT room_id FROM room_lifecycle WHERE state='running'").map(r => r.room_id)
      : []);
    for (const candidate of running.size ? rooms.list() : []) {
      if (!running.has(candidate.room_id) || candidate.visibility !== "private" ||
          !candidate.cloned_from_manifest_sha256 || !candidate.cloned_from_room_id) continue;
      const room = ownedRoom(sql, rooms, binding, candidate.room_id);
      if (!room || room.owner_id !== owner_id || room.project_id !== project_id || room.privacy?.engine !== "rings" ||
          !room.cloned_from_room_id || !room.campus_id || !privateBaySlots(room.campus_id).length ||
          !roomLeaseCurrent(sql, room.room_id)) continue;
      const source = resolveForkManifest(room.cloned_from_room_id);
      if (!source || source.room_id !== room.cloned_from_room_id ||
          source.manifest_sha256 !== room.cloned_from_manifest_sha256 || source.campus_id !== room.campus_id) continue;
      eligible.push({
        room_id: room.room_id,
        name: room.name,
        revision: room.revision,
        campus: source.campus_id,
        manifest: source.manifest_sha256,
        lease: requireRoomCapacity(sql, room.room_id),
      });
    }
    return privateBayRequest(sql, {
      owner_id,
      project_id,
      rooms: eligible,
      command(route, key, input, write) {
        workspace.command(route, key, input, () => {
          write();
          return { committed: true };
        });
      },
    }, command);
  });
}
