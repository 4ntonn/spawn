import type { RoomCapabilityName, RoomKind, RoomRoleName } from "../../../api/roomTypes";

export interface DiscoveryDistrict {
  id: string;
  name: string;
  description: string;
  topics: readonly { id: string; name: string }[];
}

export interface DiscoveryResident {
  /** Stable role slot within this definition. Enroll an agent identity separately. */
  id: string;
  name: string;
  kind: "agent" | "human";
  instruction: string;
  nativeRole?: RoomRoleName;
}

export interface DiscoveryRoom {
  id: string;
  name: string;
  district: string;
  topic: string;
  capability: string;
  tags: readonly string[];
  brief: string;
  /** The method, material, and acceptance conditions travel with this revision. */
  method: string;
  workspaceKind: RoomKind;
  /** Requested SPAWN capabilities. Actual availability comes from the room host. */
  nativeCapabilities: readonly RoomCapabilityName[];
  /** Additional specialist tooling, permissions, or physical confirmations. */
  requirements: string;
  residents: readonly DiscoveryResident[];
  workflow: readonly {
    id: string;
    roleId: string;
    action: string;
    /** External specialist execution is not provided by the text runner. Require owner-supplied evidence instead. */
    manualEvidence?: "record" | "image" | "video";
    /** Earlier accepted outputs for this step. An empty list starts a blind reading.
     * When omitted the workflow uses the immediately preceding accepted output. */
    inputStepIds?: readonly string[];
  }[];
  output: string;
  acceptance: string;
  exchanges: readonly { target: string; description: string }[];
}

export type DiscoveryDefinition = Omit<DiscoveryRoom, "residents"> & {
  residents: readonly Omit<DiscoveryResident, "instruction">[];
};
