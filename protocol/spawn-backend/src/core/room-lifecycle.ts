import { assert, hash, rows, type SqlLike } from "../common";
import { verifiedSkillsHash } from "./room-skills";
import type { RoomWorkspace } from "../room-contracts";
import type { RoomLifecycleRoomPort as RoomStore, RoomLifecycleWorkspacePort as WorkspaceStore, RoomLifecycleStrategyPort, LifecycleRunHost, RoomRunPolicy } from "./room-lifecycle-ports";
import type { CoreSessionBinding } from "../session-fence";
import type { RoomLifecycleCommand, RoomLifecycleReceipt, RoomPower } from "./room-lifecycle-contracts";

import {
  exists,
  initialGeneration,
  power,
  readOwnedPrivateRoom,
  requireRoomCapacity,
  roomLeaseCurrent,
} from "./room-lifecycle-observation";
export { requireRoomCapacity, roomLeaseCurrent };

export function ownedPrivateRoom(sql: SqlLike, rooms: Pick<RoomStore, "get">, session: CoreSessionBinding, id: string) {
  readOwnedPrivateRoom(sql, session, id);
  return rooms.get(id);
}

function skillHash(sql: SqlLike, room: RoomWorkspace, owner: string) {
  // These are the Workspace's installed skill inputs. Do not copy prompts,
  // artifacts, provider credentials or session material into the receipt.
  const declarations = exists(sql, "external_room_declarations")
    ? rows<{ body: string }>(
        sql,
        "SELECT body FROM external_room_declarations WHERE room=? ORDER BY installation",
        room.room_id,
      ).map(({ body }) => {
        const entry = JSON.parse(body);
        assert(
          entry.owner_id === owner && entry.project_id === room.project_id && entry.room_id === room.room_id,
          "ROOM_SKILL_SCOPE_CHANGED",
          409,
        );
        return {
          installation_id: entry.installation_id,
          capabilities: entry.capabilities,
          services: entry.services,
          revision: entry.revision,
        };
      })
    : [];
  return hash({
    kind: room.kind,
    skills_manifest_sha256: verifiedSkillsHash(room),
    roles: room.roles,
    capabilities: room.capabilities,
    mods: room.config.kind === "video" ? room.config.mods : undefined,
    declarations,
  });
}

// Paper strategies have their own durable scheduler and do not use room run
// policies. Retire their authority at the transition, even if no alarm runs
// while the room is off. The native resume command issues fresh authority.
function pauseRoomStrategies(
  sql: SqlLike,
  scope: CoreSessionBinding["scope"],
  roomId: string,
  leaseGeneration: number,
  strategies?: RoomLifecycleStrategyPort,
) {
  if (!exists(sql, "trading_autonomous_runs")) return;
  assert(strategies, "ROOM_STRATEGY_STORE_REQUIRED", 503);
  strategies.assertSqlAuthority(sql, scope);
  const store = strategies;
  for (const run of store.list(roomId)) {
    if (
      run.status !== "starting" &&
      run.status !== "running" &&
      !(run.status === "awaiting_original" && run.after_original === "running")
    )
      continue;
    assert(run.room_id === roomId && run.owner_id === scope.owner_id &&
      run.project_id === scope.project_id, "AUTONOMOUS_RECORD_CORRUPT", 500);
    const revision = run.revision;
    run.revision++;
    run.epoch++;
    // A pending original keeps its own immutable admission and may still
    // settle. No new decision may use the previous session or start ticket.
    run.authorization_hash = hash({
      kind: "room-lifecycle-pause.v1",
      prior: run.authorization_hash,
      lease_generation: leaseGeneration,
      run_id: run.run_id,
      epoch: run.epoch,
    });
    run.status = run.pending ? "awaiting_original" : "paused";
    run.after_original = "paused";
    run.reason = "ROOM_LIFECYCLE_PAUSED";
    run.next_due_ms = run.pending?.settle_due_ms ?? null;
    store.save(run, revision);
  }
}

function writePower(sql: SqlLike, room_id: string, value: RoomPower) {
  const { state, power_generation, lease_generation, skill_snapshot_hash } = value;
  sql.exec(`CREATE TABLE IF NOT EXISTS room_lifecycle(
        room_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('running','stopping','off','restarting')),
        power_generation INTEGER NOT NULL, lease_generation INTEGER NOT NULL, skill_snapshot_hash TEXT NOT NULL)`);
  sql.exec(
    `INSERT INTO room_lifecycle(room_id,state,power_generation,lease_generation,skill_snapshot_hash)
        VALUES(?,?,?,?,?) ON CONFLICT(room_id) DO UPDATE SET state=excluded.state,
        power_generation=excluded.power_generation, lease_generation=excluded.lease_generation,
        skill_snapshot_hash=excluded.skill_snapshot_hash`,
    room_id,
    state,
    power_generation,
    lease_generation,
    skill_snapshot_hash,
  );
}

// Both paths run in the same SQLite transaction as the new room body and
// command receipt. A new clone has no running lease; an edit invalidates the
// previous lease without implicitly starting or restarting its room.
export function installRoomSkills(
  sql: SqlLike,
  session: CoreSessionBinding,
  room: RoomWorkspace,
  operation: "clone" | "skills",
  strategies?: RoomLifecycleStrategyPort,
) {
  const current = power(sql, room.room_id);
  const clone = operation === "clone";
  assert(!clone || !current, "ROOM_LIFECYCLE_CONFLICT", 409);
  assert(!current || current.state === "off" || current.state === "running", "ROOM_TRANSITION_PENDING", 409);
  const lease_generation = clone ? initialGeneration : (current?.lease_generation ?? initialGeneration) + 1;
  assert(Number.isSafeInteger(lease_generation), "ROOM_GENERATION_EXHAUSTED", 409);
  writePower(sql, room.room_id, {
    state: clone ? "off" : (current?.state ?? "running"),
    power_generation: current?.power_generation ?? initialGeneration,
    lease_generation,
    skill_snapshot_hash: skillHash(sql, room, session.scope.owner_id),
  });
  if (!clone) pauseRoomStrategies(sql, session.scope, room.room_id, lease_generation, strategies);
}

/** Preflight returns a read or an exact prior receipt. A fresh write repeats
 * every check after wake invalidation, in the same transaction as the receipt.
 * Both phases use the local session fence on entry AND on transaction exit. */
export function roomLifecyclePhase(
  sql: SqlLike,
  workspace: WorkspaceStore,
  rooms: RoomStore,
  session: CoreSessionBinding,
  command: RoomLifecycleCommand,
  commit: boolean,
  strategies?: RoomLifecycleStrategyPort,
): RoomLifecycleReceipt | undefined {
  workspace.assertSqlAuthority(sql);
  rooms.assertSqlAuthority(sql);
  return workspace.readWithSession(session, () => {
    const { room_id, action } = command;
    const room = ownedPrivateRoom(sql, rooms, session, room_id);
    const snapshot = () => skillHash(sql, room, session.scope.owner_id);
    const current = power(sql, room_id);
    if (action === "lifecycle") {
      return {
        room_id,
        revision: room.revision,
        ...(current ?? {
          state: "running" as const,
          power_generation: initialGeneration,
          lease_generation: initialGeneration,
          skill_snapshot_hash: snapshot(),
        }),
        wake_eligible: !current || current.state === "running",
      };
    }
    const route = "room-lifecycle-v1/" + room_id;
    const input = { action, expected_revision: command.expected_revision };
    const prior = workspace.lookupCommand<RoomLifecycleReceipt>(route, command.key, input);
    if (prior) return prior;
    assert(room.revision === command.expected_revision, "ROOM_VERSION_CONFLICT", 409);
    const restart = action === "restart";
    if (!restart) requireRoomCapacity(sql, room_id);
    if (!commit) return undefined;
    return workspace.command(route, command.key, input, () => {
      const power_generation = (current?.power_generation ?? initialGeneration) + Number(restart);
      const lease_generation = (current?.lease_generation ?? initialGeneration) + 1;
      assert(Number.isSafeInteger(lease_generation), "ROOM_GENERATION_EXHAUSTED", 409);
      // The two transient states are fail-closed and transaction-local. There
      // is no asynchronous drain and no BudgetLedger cancellation or release.
      const skill_snapshot_hash = restart || !current ? snapshot() : current.skill_snapshot_hash;
      writePower(sql, room_id, {
        state: restart ? "restarting" : "stopping",
        power_generation,
        lease_generation,
        skill_snapshot_hash,
      });
      pauseRoomStrategies(sql, session.scope, room_id, lease_generation, strategies);
      // Advance the native revision too, fencing pending approvals and scouts
      // that already pin it. RoomStore maintains its event and publication rows.
      const { revision } = rooms.patch(room_id, { expected_revision: room.revision });
      const state = restart ? "running" : "off";
      sql.exec("UPDATE room_lifecycle SET state=? WHERE room_id=?", state, room_id);
      return {
        room_id,
        revision,
        state,
        power_generation,
        lease_generation,
        skill_snapshot_hash,
        wake_eligible: restart,
      } satisfies RoomLifecycleReceipt;
    });
  });
}

/** The Workspace's ordinary run-policy and execution hooks share this SQL
 * connection. Keep the immutable policy (including its hash) unchanged.
 * Legacy leases are generation one and cannot be refreshed by policy replay. */
export class LifecycleWorkspaceStore<Run extends { run_id: string } = { run_id: string }>
  implements WorkspaceStore {
  constructor(
    private readonly lifecycleSql: SqlLike,
    private readonly host: LifecycleRunHost<Run>,
  ) {
    host.assertSqlAuthority(lifecycleSql);
  }
  assertSqlAuthority(sql: SqlLike) { this.host.assertSqlAuthority(sql); }
  readWithSession<T>(session: unknown, operation: () => T): T {
    return this.host.readWithSession(session, operation);
  }
  lookupCommand<T>(route: string, key: string, input: unknown) {
    return this.host.lookupCommand<T>(route, key, input);
  }
  command<T>(route: string, key: string, input: unknown, operation: () => T): T {
    return this.host.command(route, key, input, operation);
  }
  atomic<T>(operation: () => T): T { return this.host.atomic(operation); }
  roomRunPolicy(run: string) { return this.host.roomRunPolicy(run); }

  withPrivateRoomTask<T>(roomId: string, work: () => T): T {
    requireRoomCapacity(this.lifecycleSql, roomId);
    return this.host.withPrivateRoomTask(roomId, work);
  }
  setRoomRunPolicy(run: string, policy: RoomRunPolicy) {
    this.atomic(() => {
      const sql = this.lifecycleSql;
      const generation = requireRoomCapacity(sql, policy.room_id);
      const existing = this.roomRunPolicy(run);
      if (existing) this.requireRunLease(run);
      this.host.setRoomRunPolicy(run, policy);
      if (!existing && generation !== initialGeneration) {
        sql.exec(
          "CREATE TABLE IF NOT EXISTS room_run_leases(run_id TEXT PRIMARY KEY,room_id TEXT NOT NULL,lease_generation INTEGER NOT NULL)",
        );
        sql.exec("INSERT INTO room_run_leases VALUES(?,?,?)", run, policy.room_id, generation);
      }
    });
  }
  private runLease(run: string, room: string) {
    if (!exists(this.lifecycleSql, "room_run_leases")) return initialGeneration;
    return (
      rows<{ lease_generation: number }>(
        this.lifecycleSql,
        "SELECT lease_generation FROM room_run_leases WHERE run_id=? AND room_id=?",
        run,
        room,
      )[0]?.lease_generation ?? initialGeneration
    );
  }
  requireRunLease(run: string) {
    const policy = this.roomRunPolicy(run);
    if (policy) requireRoomCapacity(this.lifecycleSql, policy.room_id, this.runLease(run, policy.room_id));
  }
  runLeaseCurrent(run: string) {
    const policy = this.roomRunPolicy(run);
    return !policy || roomLeaseCurrent(this.lifecycleSql, policy.room_id, this.runLease(run, policy.room_id));
  }
  assertRoomExecution(run: string, mode?: "injected_test" | "live") {
    this.requireRunLease(run);
    this.host.assertRoomExecution(run, mode);
  }
  admittedRuns() {
    const runs = this.host.admittedRuns();
    if (!exists(this.lifecycleSql, "room_lifecycle")) return runs;
    return runs.filter((run) => this.runLeaseCurrent(run.run_id));
  }
}
