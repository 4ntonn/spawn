import { assert, hash, rows, type SqlLike } from "../common";
import type { OutsourceActor } from "./owner-approved-outsource-journal";
import type { OutsourceWorkspace } from "./owner-approved-outsource-workspace";

type Policy = {
  NATIVE_WORK_DECISION_ENABLED?: string;
  NATIVE_COLLABORATION_PROPOSALS_ENABLED?: string;
  PLATFORM_HIRING_ENABLED?: string;
  /** The host explicitly projects an absent override to null. Omission fails
   * closed so an unprojected native environment cannot bypass this gate. */
  delegationOverride: string | null;
};
/** Reuse the configured native host. Neither a canary nor an unmounted
 * execution mode can nominate a quote or issue an approval. */
export function requireOutsourcePolicy(
  env: Policy,
  nativeMounted: boolean,
  mode: "injected_test" | "live" | null,
) {
  assert(
    env.NATIVE_WORK_DECISION_ENABLED === "true" &&
      env.NATIVE_COLLABORATION_PROPOSALS_ENABLED === "true" &&
      env.PLATFORM_HIRING_ENABLED === "true" &&
      env.delegationOverride === null &&
      nativeMounted === true &&
      (mode === "injected_test" || mode === "live"),
    "OUTSOURCE_HANDOFF_UNAVAILABLE",
    503,
  );
}

interface Source extends Pick<
  OutsourceWorkspace,
  "admit" | "receiver" | "accept"
> {
  sql: SqlLike;
  workspace: {
    principal: OutsourceWorkspace["principal"];
    readWithSession<T>(session: unknown, fn: () => T): T;
    coordinatorRun(
      id: string,
    ): { room_id: string; room_revision: number; effect_id: string } | null;
    coordinatorModelResult(id: string, effect: string): unknown;
  };
  rooms: {
    get(id: string): {
      room_id: string;
      project_id: string;
      revision: number;
      kind: string;
    };
    assertPrivateExternalOperation(id: string): void;
  };
  atomic<T>(fn: () => T): T;
  /** Existing selected-room read policy, including private egress exclusions. */
  selected(id: string): void;
  lease(id: string): number;
  policy(): void;
}

/** Only bind an existing Workspace. Never provision a source, create a quote,
 * run a model or change the authority of a caller during a read. */
export function bindOutsourceRuntime(
  source: Source,
  actor: OutsourceActor,
  session: unknown,
) {
  const { sql, workspace, rooms } = source;
  const { owner_id, project_id, room_id } = actor;
  assert(
    actor.grant ? session === undefined : !!session,
    "OUTSOURCE_OWNER_REQUIRED",
    403,
  );
  const owns = () => {
    const [identity] = rows<{ body: string }>(
      sql,
      "SELECT body FROM workspace_identity WHERE id=1",
    );
    assert(
      identity &&
        hash(JSON.parse(identity.body)) === hash(workspace.principal) &&
        workspace.principal.owner_id === owner_id &&
        workspace.principal.project_id === project_id,
      "NOT_FOUND",
      404,
    );
    if (actor.grant) source.selected(room_id);
    const [found] = rows<{ body: string }>(
      sql,
      "SELECT body FROM room_workspaces WHERE room_id=? AND owner=? AND project=?",
      room_id,
      owner_id,
      project_id,
    );
    assert(found, "NOT_FOUND", 404);
    const original = JSON.parse(found.body);
    assert(
      original.room_id === room_id &&
        original.project_id === project_id &&
        (original.owner_id === undefined || original.owner_id === owner_id),
      "NOT_FOUND",
      404,
    );
    return original;
  };
  const room = () => {
    const original = owns();
    source.policy();
    rooms.assertPrivateExternalOperation(room_id);
    const r = rooms.get(room_id);
    assert(
      r.room_id === room_id &&
        r.project_id === project_id &&
        r.revision === original.revision &&
        r.kind === original.kind,
      "OUTSOURCE_DECISION_CHANGED",
      409,
    );
    return {
      kind: r.kind,
      revision: r.revision,
      lease_generation: source.lease(room_id),
    };
  };
  return {
    sql,
    principal: workspace.principal,
    transaction: <T>(fn: () => T) =>
      actor.grant ? source.atomic(fn) : workspace.readWithSession(session, fn),
    owns: () => {
      owns();
    },
    room,
    capture: (run: string) => {
      const marker = workspace.coordinatorRun(run);
      if (!marker) return null;
      assert(
        marker.room_id === room_id && marker.room_revision === owns().revision,
        "OUTSOURCE_DECISION_CHANGED",
        409,
      );
      return workspace.coordinatorModelResult(run, marker.effect_id);
    },
    receiver: source.receiver,
    admit: source.admit,
    accept: actor.grant ? undefined : source.accept,
  };
}
