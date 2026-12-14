import type { CreateAgentInput, ModelRoute } from "../../api/types";
import type {
  RoomCapability,
  RoomCreateRequest,
  RoomRoleName,
} from "../../api/roomTypes";

/** Private, inert configuration. Not a server record or an authorization token. */
export interface CreationDraft {
  schema_version: "spawn.creation-draft.v1";
  draft_id: string;
  revision: number;
  agents: { key: string; input: CreateAgentInput }[];
  rooms: {
    key: string;
    input: RoomCreateRequest;
    roles: { role: RoomRoleName; agent_key: string }[];
  }[];
  lineage: {
    source_id: string;
    source_version: number;
    source_digest: string;
    license: string;
    attribution: string;
  }[];
}

/** Supplied by an authenticated export authority, never trusted from an import. */
export interface ConfigurationExportGrant {
  source_id: string;
  source_version: number;
  source_digest: string;
  destination_scope: string;
  license: string;
  attribution: string;
}

export type CreationStep =
  | {
      step_id: string;
      kind: "agent";
      key: string;
      depends_on: string[];
      input: CreateAgentInput;
    }
  | {
      step_id: string;
      kind: "room";
      key: string;
      depends_on: string[];
      input: RoomCreateRequest;
    }
  | {
      step_id: string;
      kind: "role";
      key: string;
      depends_on: string[];
      room_key: string;
      agent_key: string;
      role: RoomRoleName;
    };

export interface CreationPlan {
  schema_version: "spawn.creation-plan.v1";
  scope: string;
  draft_id: string;
  revision: number;
  digest: string;
  steps: CreationStep[];
  lineage: CreationDraft["lineage"];
  /** Creation has no execution, publishing, funding, wallet or provider operation. */
  activation: "requires_separate_authorization";
}
export interface CreationCatalogue {
  models: ModelRoute[];
  room_capabilities: RoomCapability[];
}
export interface CreationIssue {
  path: string;
  code: "MODEL_UNAVAILABLE" | "CAPABILITY_UNAVAILABLE" | "ROLE_REQUIRED";
  message: string;
  blocks: "agent_creation" | "activation";
}
