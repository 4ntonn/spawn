import { z } from "zod";
import { assert, rows, type SqlLike } from "../common";
import type { RoomWorkspace } from "../room-contracts";
import { roomCreateNameSchema } from "./room-fork-store";
import type { RoomDefinitionRoomPort as RoomStore, RoomLifecycleWorkspacePort as WorkspaceStore, RoomLifecycleStrategyPort } from "./room-lifecycle-ports";
import type { CoreSessionBinding } from "../session-fence";
import { resolveForkManifest } from "./room-fork-manifest";
import { installRoomSkills, ownedPrivateRoom } from "./room-lifecycle";
import { editSkills, roomSkillsBody } from "./room-skills";

export const catalogueForkPath = /^\/api\/v1\/public\/rooms\/([^/]{1,480})\/(?:clone|fork)$/;
export const roomSkillsPath = /^\/api\/v1\/rooms\/([A-Za-z0-9_-]{1,160})\/skills$/;
const key = z.string().regex(/^[\x21-\x7e]{1,160}$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const catalogueForkBody = z.strictObject({
  name: roomCreateNameSchema.optional(),
  expected_manifest_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export const roomDefinitionCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("clone"),
    room_id: z.union([id, z.literal("The Backrooms")]),
    key,
    body: catalogueForkBody,
  }),
  z.strictObject({ action: z.literal("skills"), room_id: id, key, body: roomSkillsBody }),
]);
export type RoomDefinitionCommand = z.infer<typeof roomDefinitionCommand>;
type Phase = { room: RoomWorkspace } | { admission: "clone" | "clips" | "skills" };

export function roomDefinitionPhase(
  sql: SqlLike,
  workspace: WorkspaceStore,
  rooms: RoomStore,
  session: CoreSessionBinding,
  command: RoomDefinitionCommand,
  commit: boolean,
  strategies?: RoomLifecycleStrategyPort,
): Phase {
  workspace.assertSqlAuthority(sql);
  rooms.assertSqlAuthority(sql);
  return workspace.readWithSession(session, () => {
    const { action, key, body } = command;
    const room_id =
      action === "clone" && command.room_id.startsWith("F01-")
        ? (resolveForkManifest(command.room_id)?.room_id ?? command.room_id)
        : command.room_id;
    const route = "room-definition-v1/" + action + "/" + room_id;
    // A public selector never authorizes a workspace snapshot. Refuse retained
    // Rings intent even if the native projection was lost.
    if (action === "clone" && rows(sql, "SELECT 1 FROM room_workspaces WHERE room_id=?", room_id).length)
      rooms.assertStandardForkSource(room_id);
    const target = action === "skills" ? ownedPrivateRoom(sql, rooms, session, room_id) : undefined;
    const prior = workspace.lookupCommand<RoomWorkspace>(route, key, body);
    if (prior) {
      if (!target) ownedPrivateRoom(sql, rooms, session, prior.room_id);
      return { room: prior };
    }
    const save = (write: () => RoomWorkspace) => ({
      room: workspace.command(route, key, body, () => {
        const room = write();
        installRoomSkills(sql, session, room, action, strategies);
        return room;
      }),
    });
    if (command.action === "skills") {
      assert(target && target.revision === command.body.expected_revision, "ROOM_VERSION_CONFLICT", 409);
      const next = editSkills(target, command.body);
      // An equivalent PUT gets its own durable receipt but must not
      // invalidate Jobs or retire a lease when no skill input changed.
      if (next.skills_manifest_sha256 === target.skills_manifest_sha256)
        return { room: workspace.command(route, key, body, () => target) };
      if (!commit) return { admission: "skills" };
      return save(() => rooms.saveSkills(room_id, target.revision, next));
    }
    const source = resolveForkManifest(room_id);
    assert(source, "PUBLIC_BACKROOM_NOT_FOUND", 404);
    assert(
      command.body.expected_manifest_sha256 === undefined ||
        command.body.expected_manifest_sha256 === source.manifest_sha256,
      "FORK_DEPENDENCY_INCOMPLETE",
      409,
    );
    if (!commit)
      return { admission: source.room_id === "CLIPS-00" ? "clips" : "clone" };
    return save(() => rooms.forkCatalogue(source, command.body.name, workspace));
  });
}
