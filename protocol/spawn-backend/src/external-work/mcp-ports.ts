import type { EngineeringCoordinatorFlags } from "./contracts";

/** Explicit local service port. A host binds its own directory or Workspace;
 * this interface does not create a namespace, credential, or room grant. */
export interface McpNamespacePort {
  idFromName(name: string): unknown;
  get(id: unknown): {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

export interface OutsourceMcpEnvironment extends EngineeringCoordinatorFlags {
  /** Host policy projection. Explicit null means no restricted delegation
   * override applies. Missing or non-null projections cannot admit outsourcing. */
  delegationOverride: string | null;
  EXTERNAL_NATIVE_REQUESTS_ENABLED?: string;
  WORKSPACES?: McpNamespacePort;
}
