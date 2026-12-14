import { z } from "zod";
import { assert, DomainError, type SqlLike } from "../common";
import type { RoomWorkspace } from "../room-contracts";
import type { CoreSessionBinding } from "../session-fence";
import { roomLifecyclePhase } from "./room-lifecycle";
import { roomLifecycleBody, roomLifecycleCommand, type RoomLifecycleCommand, type RoomLifecycleReceipt } from "./room-lifecycle-contracts";
import { roomDefinitionCommand, roomDefinitionPhase, type RoomDefinitionCommand } from "./room-definition";
import type { RoomLifecycleRoomPort as RoomStore, RoomDefinitionRoomPort, RoomLifecycleWorkspacePort as WorkspaceStore, RoomLifecycleStrategyPort } from "./room-lifecycle-ports";

function parsed<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  assert(result.success, "INVALID_BODY", 422);
  return result.data;
}

export function lifecycleInput(match: RegExpExecArray, method: string, key: string, body: unknown) {
  const [, room_id, action] = match;
  assert(method === (action === "lifecycle" ? "GET" : "POST"), "METHOD_NOT_ALLOWED", 405);
  if (action === "lifecycle") return parsed(roomLifecycleCommand, { room_id, action });
  assert(/^[\x21-\x7e]{1,160}$/.test(key), "IDEMPOTENCY_KEY_REQUIRED", 400);
  return parsed(roomLifecycleCommand, { room_id, action, key, ...parsed(roomLifecycleBody, body) });
}

// A second preflight must see the first command's receipt before it can
// invalidate Jobs. Wait only for completion, never share a caller's result
// or authority. SQLite still owns replay and revision checks across restarts.
const roomTransitions = new WeakMap<SqlLike, Map<string, Promise<void>>>();

async function serializeRoomTransition<T>(
  sql: SqlLike,
  roomId: string,
  run: () => Promise<T>,
) {
  let pending = roomTransitions.get(sql);
  if (!pending) {
    pending = new Map();
    roomTransitions.set(sql, pending);
  }
  const previous = pending.get(roomId);
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  pending.set(roomId, done);
  try {
    if (previous) await previous;
    return await run();
  } finally {
    if (pending.get(roomId) === done) pending.delete(roomId);
    release();
  }
}

// Do not enter ordinary recovery, retire calls or invalidate wake destinations
// on an observation, denied request, revision conflict or exact retry.
export async function roomLifecycleRequest(
  sql: SqlLike,
  workspace: WorkspaceStore,
  rooms: RoomStore,
  session: CoreSessionBinding,
  command: RoomLifecycleCommand,
  fresh: () => Promise<void>,
  fence: (commit: () => Promise<RoomLifecycleReceipt>) => Promise<RoomLifecycleReceipt>,
  strategies?: RoomLifecycleStrategyPort,
) {
  const phase = (commit: boolean) => roomLifecyclePhase(sql, workspace, rooms, session, command, commit, strategies);
  const run = async () => {
    await fresh();
    const prior = phase(false);
    if (prior) return prior;
    return fence(async () => {
      // Invalidating a subscribed Jobs destination is a cross-DO await.
      // Recheck Workspace ownership locally, then refresh the exact AuthVault
      // binding and check both again in the receipt transaction.
      phase(false);
      await fresh();
      const receipt = phase(true);
      assert(receipt, "ROOM_LIFECYCLE_COMMIT_FAILED", 500);
      return receipt;
    });
  };
  return command.action === "lifecycle" ? run() : serializeRoomTransition(sql, command.room_id, run);
}

export function roomDefinitionInput(
  encodedId: string, action: "skills" | "clone", method: string, key: string, body: unknown,
) {
  assert(method === (action === "skills" ? "PUT" : "POST"), "METHOD_NOT_ALLOWED", 405);
  assert(/^[\x21-\x7e]{1,160}$/.test(key), "IDEMPOTENCY_KEY_REQUIRED", 400);
  let room_id: string;
  try {
    room_id = decodeURIComponent(encodedId);
  } catch {
    throw new DomainError("INVALID_BODY", 422);
  }
  return parsed(roomDefinitionCommand, { action, room_id, key, body });
}

// Share T02's queue with restart and power-off. No asynchronous work between
// the last AuthVault refresh and the synchronous session-fenced commit.
export function roomDefinitionRequest(
  sql: SqlLike,
  workspace: WorkspaceStore,
  rooms: RoomDefinitionRoomPort,
  session: CoreSessionBinding,
  command: RoomDefinitionCommand,
  fresh: () => Promise<void>,
  fence: (commit: () => Promise<RoomWorkspace>) => Promise<RoomWorkspace>,
  admit?: (kind: "skills" | "clone" | "clips") => Promise<void>,
  strategies?: RoomLifecycleStrategyPort,
) {
  const phase = (commit: boolean) => roomDefinitionPhase(sql, workspace, rooms, session, command, commit, strategies);
  return serializeRoomTransition(sql, command.room_id, async () => {
    await fresh();
    const prior = phase(false);
    if ("room" in prior) return prior.room;
    if (admit) {
      await admit(prior.admission);
      await fresh();
      phase(false);
    }
    return fence(async () => {
      await fresh();
      const result = phase(true);
      assert("room" in result, "ROOM_DEFINITION_COMMIT_FAILED", 500);
      return result.room;
    });
  });
}
