import type { SqlLike } from "../common";
import type { RoomWorkspace } from "../room-contracts";
import type { CoreSessionBinding } from "../session-fence";
import type { BackroomManifest } from "./platform-room-seed-manifest";
import type { RoomSkills } from "./room-skills";

/** The host owns authentication and the transaction. It must check the exact
 * current session on entry and exit, using this same SQL connection. A parsed
 * binding or a public catalogue descriptor is never an authorization grant. */
export interface RoomLifecycleWorkspacePort {
  assertSqlAuthority(sql: SqlLike): void;
  readWithSession<T>(session: unknown, operation: () => T): T;
  lookupCommand<T>(route: string, key: string, input: unknown): T | null | undefined;
  command<T>(route: string, key: string, input: unknown, operation: () => T): T;
}

export interface RoomLifecycleRoomPort {
  assertSqlAuthority(sql: SqlLike): void;
  get(id: string): RoomWorkspace;
  patch(id: string, input: { expected_revision: number }): RoomWorkspace;
}

export interface RoomDefinitionRoomPort extends RoomLifecycleRoomPort {
  assertStandardForkSource(id: string): void;
  saveSkills(id: string, revision: number, skills: RoomSkills): RoomWorkspace;
  forkCatalogue(
    manifest: BackroomManifest,
    name: string | undefined,
    workspace: RoomLifecycleWorkspacePort,
  ): RoomWorkspace;
}

/** The native policy is immutable. Restarting a room never renews this policy
 * or changes its budget, tool set, execution mode or prior financial holds. */
export interface RoomRunPolicy {
  room_id: string;
  workflow_id: string | null;
  budget_cap_micro_usd: string;
  execution_mode: "injected_test" | "live";
  allowed_tools: string[];
  max_model_calls?: 1 | 2;
  native_bull_execution_digest?: string;
  state?: "active" | "revoked";
}

export interface LifecycleRunHost<Run extends { run_id: string } = { run_id: string }>
  extends RoomLifecycleWorkspacePort {
  atomic<T>(operation: () => T): T;
  withPrivateRoomTask<T>(roomId: string, operation: () => T): T;
  roomRunPolicy(run: string): RoomRunPolicy | null | undefined;
  setRoomRunPolicy(run: string, policy: RoomRunPolicy): void;
  assertRoomExecution(run: string, mode?: "injected_test" | "live"): void;
  admittedRuns(): Run[];
}

/** Only the fields changed by the native pause transition are required. The
 * host returns the whole retained record so saving never drops original data. */
export interface LifecycleStrategyRun {
  run_id: string;
  owner_id: string;
  project_id: string;
  room_id: string;
  revision: number;
  epoch: number;
  authorization_hash: string;
  status: string;
  after_original: "running" | "paused" | "stopped";
  pending: { settle_due_ms: number } | null;
  reason: string | null;
  next_due_ms: number | null;
}

/** Adapter for the host's retained strategy store, inside the same transaction.
 * A room with a strategy table fails closed if this adapter is missing. */
export interface RoomLifecycleStrategyPort {
  assertSqlAuthority(sql: SqlLike, scope: CoreSessionBinding["scope"]): void;
  list(roomId: string): LifecycleStrategyRun[];
  save(run: LifecycleStrategyRun, expectedRevision: number): void;
}
