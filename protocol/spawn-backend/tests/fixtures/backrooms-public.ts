import type { BackroomManifest } from "../../src/core/platform-room-seed-manifest";
import { platformSeedScope, type PlatformRoomSeedConfiguration } from "../../src/core/platform-room-seed-contracts";
import { buildPlatformRoomSeedPacket, platformSeedAgentKey } from "../../../src/features/platformRooms/platformRoomSeedPlan";
import { platformRoomSeedsV1 } from "../../../src/features/platformRooms/platformRoomSeeds.v1";

// Synthetic bindings have no relationship to any deployed owner, model route,
// room or signing identity. Public descriptors do not carry deployment IDs.
export const fixtureRoomId = (manifest: BackroomManifest) =>
  "room_fixture_" + manifest.room_id.replace(/[^A-Za-z0-9_-]/g, "_");
const operator = {
  owner_id: "public_fixture_operator",
  project_id: "public_fixture_project",
  wallet_public_key: "1".repeat(32),
};
export const PLATFORM_ROOM_SEED_CONFIGURATION: PlatformRoomSeedConfiguration = {
  operator,
  source_artifact_sha256: "a".repeat(64),
  publish_catalogue: true,
  packet: buildPlatformRoomSeedPacket({
    scope: platformSeedScope(operator),
    model_route_ids: Object.fromEntries(platformRoomSeedsV1.templates.flatMap(template =>
      template.roles.map(role => [platformSeedAgentKey(template.seed_id, role.role), "fixture-model-route"]),
    )),
  }),
};
