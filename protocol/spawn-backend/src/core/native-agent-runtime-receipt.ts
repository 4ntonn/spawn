import { z } from "zod";
import type { Principal } from "../contracts";
import {
  WorkspaceSessionFence,
  type CoreSessionBinding,
} from "../session-fence";
import {
  readOwnedPrivateRoom,
  requireRoomCapacity,
} from "./room-lifecycle-observation";
import { verifiedSkillsHash } from "./room-skills";
import { assert, hash, noSecrets, rows, type SqlLike } from "../common";

export const privateRunReceiptPath =
  /^\/api\/v1\/rooms\/([A-Za-z0-9_-]{1,160})\/agents\/(local_agent_[a-f0-9]{32})\/runs\/receipt$/;

export const privateRunReceiptQuery = z.strictObject({
  room_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,160}$(?![\s\S])/)
    .refine((value) => noSecrets(value) && !/sk-or-v1-/i.test(value)),
  binding_id: z.string().regex(/^local_agent_[a-f0-9]{32}$(?![\s\S])/),
  key: z
    .string()
    .regex(/^[\x21-\x7e]{1,160}$(?![\s\S])/)
    .refine((value) => noSecrets(value) && !/sk-or-v1-/i.test(value)),
  intent_sha256: z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/),
});

export type PrivateRunReceiptQuery = z.infer<typeof privateRunReceiptQuery>;

export function privateRunReceiptInput(
  request: Request,
): PrivateRunReceiptQuery {
  const url = new URL(request.url);
  const path = privateRunReceiptPath.exec(url.pathname);
  assert(path, "NOT_FOUND", 404);
  assert(request.method === "GET", "METHOD_NOT_ALLOWED", 405);
  assert(
    !url.search && request.body === null && !request.headers.has("upgrade"),
    "INVALID_ROOM_AGENT_REQUEST",
    422,
  );
  const parsed = privateRunReceiptQuery.safeParse({
    room_id: path[1],
    binding_id: path[2],
    key: request.headers.get("idempotency-key"),
    intent_sha256: request.headers.get("x-spawn-intent-sha256"),
  });
  assert(parsed.success, "INVALID_ROOM_AGENT_REQUEST", 422);
  return parsed.data;
}

// Called inside an authorized Workspace read. Never reconstruct the brief,
// run command(), or read the model output to recover the receipt pointer.
export function readPrivateRunPointer(
  sql: SqlLike,
  query: PrivateRunReceiptQuery,
  lease: number,
): { run_id: string } {
  const { room_id, binding_id, key, intent_sha256 } = query;
  const tables = rows(
    sql,
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('commands','local_agent_runs_v1')",
  );
  assert(tables.length === 2, "ROOM_AGENT_RUN_NOT_FOUND", 404);
  const [row] = rows<{ body_hash: string; run_id: string }>(
    sql,
    `SELECT c.body_hash, r.id AS run_id FROM commands c
       JOIN local_agent_runs_v1 r ON r.id=json_extract(c.result,'$.run_id')
       WHERE c.route=? AND c.key=? AND r.room=? AND r.binding=?
         AND json_extract(r.body,'$.run_id')=r.id
         AND json_extract(r.body,'$.room_id')=r.room
         AND json_extract(r.body,'$.binding_id')=r.binding
         AND json_extract(r.body,'$.lease_generation')=?`,
    "room-agent-v1/run/" + room_id,
    key,
    room_id,
    binding_id,
    lease,
  );
  assert(
    row &&
      /^local_run_[a-f0-9]{32}$(?![\s\S])/.test(row.run_id) &&
      /^sha256:[a-f0-9]{64}$(?![\s\S])/.test(row.body_hash) &&
      hash([key, row.body_hash]).slice(7) === intent_sha256,
    "ROOM_AGENT_RUN_NOT_FOUND",
    404,
  );
  return { run_id: row.run_id };
}

// A pointer is not a new admission or output release. Do not load keys,
// reserve a grant, consult a provider or advance a run during this lookup.
// The caller binds the DO identity and holds one synchronous transaction.
export function observePrivateRunReceipt(
  sql: SqlLike,
  session: { principal: Principal; binding: CoreSessionBinding },
  query: PrivateRunReceiptQuery,
  now: number,
) {
  const { principal, binding } = session;
  const { owner_id, project_id } = principal;
  WorkspaceSessionFence.assertExistingWorkspaceSession(
    sql,
    binding,
    { owner_id, project_id },
    now,
  );
  const unavailable = "ROOM_AGENT_RUN_NOT_FOUND";
  const tables = rows(
    sql,
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('workspace_identity','room_workspaces','local_agent_bindings_v1')",
  );
  assert(tables.length === 3, unavailable, 404);
  const [retained] = rows<{ body: string }>(
    sql,
    "SELECT body FROM workspace_identity WHERE id=1",
  );
  assert(
    retained && hash(JSON.parse(retained.body)) === hash(principal),
    unavailable,
    404,
  );
  const room = readOwnedPrivateRoom(sql, binding, query.room_id);
  const generation = requireRoomCapacity(sql, query.room_id);
  const manifest = verifiedSkillsHash(room);
  assert(
    manifest && Number.isSafeInteger(generation) && generation > 0,
    unavailable,
    404,
  );
  const [row] = rows<{ body: string }>(
    sql,
    "SELECT body FROM local_agent_bindings_v1 WHERE room=? AND id=? AND revision=? AND active=1",
    query.room_id,
    query.binding_id,
    room.revision,
  );
  assert(row, unavailable, 404);
  const pin = JSON.parse(row.body);
  assert(
    (pin.kind === "byok" || pin.kind === "byoa") &&
      pin.room_id === query.room_id &&
      pin.binding_id === query.binding_id &&
      pin.revision === room.revision &&
      pin.lease_generation === generation &&
      pin.skills_manifest_sha256 === manifest &&
      room.skills?.some((skill) => skill.skill_id === pin.skill_id),
    unavailable,
    404,
  );
  return readPrivateRunPointer(sql, query, generation);
}
