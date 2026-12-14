import type { SqlLike } from "../common";
import type { Principal } from "../contracts";
import type { RoomKind, RoomWorkspace } from "../room-contracts";
import type { CoreSessionBinding } from "../session-fence";

/** The host owns the connection and transaction. It checks the current session
 * both before and after the synchronous operation; parsing a binding does not
 * confer authority. Command receipts commit atomically with their writes. */
export interface CapabilityWorkspacePort {
  assertSqlAuthority(sql: SqlLike): void;
  readWithSession<T>(session: CoreSessionBinding, operation: () => T): T;
  command<T>(route: string, key: string, input: unknown, operation: () => T): T;
}

export interface PrivateBayRoomPort {
  assertSqlAuthority(sql: SqlLike): void;
  get(id: string): RoomWorkspace;
  list(): RoomWorkspace[];
}

/** Used only inside an already authenticated Workspace command. The host must
 * bind its principal and SQL connection to the same current owner/project. */
export interface CapabilityCompanionWorkspacePort {
  readonly principal: Principal;
  assertSqlAuthority(sql: SqlLike): void;
  command<T>(route: string, key: string, input: unknown, operation: () => T): T;
}

export interface CapabilityCompanionRoomPort {
  assertDiscoveryScope(workspace: CapabilityCompanionWorkspacePort): void;
  create(input: {
    kind: RoomKind;
    visibility: "public";
    name: string;
    description: string;
    brief: string;
  }): RoomWorkspace;
}
