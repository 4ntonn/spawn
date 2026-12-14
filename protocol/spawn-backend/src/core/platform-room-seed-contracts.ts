import { z } from "zod";
import { assert, hash } from "../common";
import type { Principal } from "../contracts";
import type { RoomKind } from "../room-contracts";
import {
  buildPlatformRoomSeedPacket,
  type PlatformSeedPacket,
  type RegisteredPlatformSeed,
} from "../../../src/features/platformRooms/platformRoomSeedPlan";

const key = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const bareDigest = z.string().regex(/^[a-f0-9]{64}$/);
/** Server composition supplies the exact S5 packet, explicit model selections
 * and existing signing operator. No HTTP request supplies these authorities. */
export interface PlatformRoomSeedConfiguration {
  operator: Principal;
  source_artifact_sha256: string;
  packet: PlatformSeedPacket;
  /** Public catalogue metadata only. Contacts/prices/paid offers remain unset. */
  publish_catalogue: boolean;
}
const configuration = z
  .object({
    operator: z
      .object({
        owner_id: key,
        project_id: key,
        wallet_public_key: z.string().min(32).max(64),
      })
      .strict(),
    source_artifact_sha256: bareDigest,
    packet: z.unknown(),
    publish_catalogue: z.boolean(),
  })
  .strict();
export function parsePlatformSeedConfiguration(
  value: unknown,
): PlatformRoomSeedConfiguration {
  const parsed = configuration.safeParse(value);
  assert(parsed.success, "INVALID_PLATFORM_SEED_CONFIGURATION", 422);
  const result = structuredClone(parsed.data) as PlatformRoomSeedConfiguration;
  const packet = result.packet;
  assert(
    packet && packet.plan && packet.draft && Array.isArray(packet.draft.agents),
    "INVALID_PLATFORM_SEED_CONFIGURATION",
    422,
  );
  const expected = buildPlatformRoomSeedPacket({
    scope: packet.plan.scope,
    templates: packet.templates,
    model_route_ids: Object.fromEntries(
      packet.draft.agents.map((agent) => [
        agent.key,
        agent.input.model_route_id,
      ]),
    ),
  });
  assert(hash(expected) === hash(packet), "PLATFORM_SEED_PACKET_CHANGED", 409);
  return result;
}
export function platformSeedScope(
  operator: Pick<Principal, "owner_id" | "project_id">,
): string {
  return (
    "creation_ui_" +
    hash({
      domain: "spawn.creation-ui-scope.v1",
      scope: { owner_id: operator.owner_id, project_id: operator.project_id },
    }).slice(7)
  );
}
export const platformSeedRequestSchema = z
  .object({
    catalogue_id: z.literal("spawn-demo-platform-rooms"),
    catalogue_version: z.literal(1),
    manifest_digest: bareDigest,
    plan_digest: bareDigest,
  })
  .strict();
export interface PlatformRoomSeedProjection {
  room_id: string;
  name: string;
  description: string;
  kind: RoomKind;
  owned_by: "platform";
  seed_state: "idle";
  state_observed_at: string;
  /** Private seed bindings confer no approved public contact identity. */
  agents: [];
  tasks: [];
  public_contact: null;
  service: { availability: "unconfigured"; customer_price: null };
  provenance: {
    catalogue_id: "spawn-demo-platform-rooms";
    catalogue_version: 1;
    seed_id: string;
    template_version: number;
    manifest_digest: string;
    plan_digest: string;
    source_artifact_sha256: string;
  };
}
export interface PlatformRoomSeedReceipt {
  schema_version: "spawn.platform-room-seed-receipt.v1";
  catalogue_id: "spawn-demo-platform-rooms";
  catalogue_version: 1;
  manifest_digest: string;
  plan_digest: string;
  source_artifact_sha256: string;
  created_at: string;
  identities: {
    identity_key: string;
    agent_id: string;
    agent_version: number;
    room_id: string;
    room_revision: number;
    role_id: string;
    role: string;
    public_contact_identity: null;
  }[];
  registration: RegisteredPlatformSeed;
  activation: "none";
  offers_enabled: false;
}
