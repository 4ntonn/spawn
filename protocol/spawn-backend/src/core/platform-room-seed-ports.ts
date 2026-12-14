import type { SqlLike } from "../common";
import type { AgentProfile, CreateAgentInput, ModelRoute, Principal } from "../contracts";
import type { RoomAssignRoleRequest, RoomCreateRequest, RoomRoleName, RoomWorkspace } from "../room-contracts";
import type { DiscoveryWorkspace } from "../../../src/api/discoveryWorkspace";
import type { PlatformSeedPacket, RegisteredPlatformSeed } from "../../../src/features/platformRooms/platformRoomSeedPlan";
import type { RoomLifecycleWorkspacePort } from "./room-lifecycle-ports";

/** Authoritative host adapters share one transaction and one owner/project.
 * Provisioning can create private configuration and fresh agents; it cannot
 * dispatch work, publish an offer, contact a provider or reserve money. */
export interface PlatformSeedWorkspacePort extends RoomLifecycleWorkspacePort {
  readonly principal: Principal;
  readonly routes: readonly ModelRoute[];
  createAgent(input: CreateAgentInput): AgentProfile;
  getAgent(id: string): AgentProfile;
  nowTimestamp(): number;
}

export interface PlatformSeedRoomPort {
  readonly principal: Principal;
  assertSqlAuthority(sql: SqlLike): void;
  atomic<T>(operation: () => T): T;
  assertDiscoveryScope(workspace: RoomLifecycleWorkspacePort): void;
  create(input: RoomCreateRequest): RoomWorkspace;
  createOwned(input: RoomCreateRequest, workspace: PlatformSeedWorkspacePort): RoomWorkspace;
  get(id: string): RoomWorkspace;
  listWorkflows(id: string): readonly unknown[];
  assignRole(id: string, input: RoomAssignRoleRequest, agent: AgentProfile): RoomWorkspace;
  enrollPrivate(id: string, workspace: PlatformSeedWorkspacePort): RoomWorkspace;
  installDiscovery(
    id: string,
    expectedRevision: number,
    state: DiscoveryWorkspace,
    roster: { agent: AgentProfile; nativeRole?: RoomRoleName }[],
  ): RoomWorkspace;
}

export interface PlatformSeedServiceBindingInput {
  principal: Principal;
  authenticated_seed_scope: string;
  packet: PlatformSeedPacket;
  registered: RegisteredPlatformSeed;
  publications: Readonly<Record<string, never>>;
  deliverable_checks: Readonly<Record<string, never>>;
}

export interface PlatformSeedServicePort {
  /** Optional existing commissioning adapter. Seed completion grants no
   * contact publication, provider or payment authority. */
  bindPlatformSeedServices(input: PlatformSeedServiceBindingInput): readonly unknown[];
}
