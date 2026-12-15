import { describe, expect, it } from "vitest";
import {
  buildPlatformRoomSeedPacket,
  platformSeedAgentKey,
  platformSeedManifestDigest,
} from "../../../src/features/platformRooms/platformRoomSeedPlan";
import { platformRoomSeedsV1 } from "../../../src/features/platformRooms/platformRoomSeeds.v1";

const model_route_ids = Object.fromEntries(
  platformRoomSeedsV1.templates.flatMap((template) =>
    template.roles.map((role) => [
      platformSeedAgentKey(template.seed_id, role.role),
      "fixture-model-route",
    ]),
  ),
);

describe("platform seed template order", () => {
  it("the same templates in a different order build the identical packet", () => {
    const reversed = [...platformRoomSeedsV1.templates].reverse();
    const expected = buildPlatformRoomSeedPacket({
      scope: "fixture-scope",
      model_route_ids,
    });
    const actual = buildPlatformRoomSeedPacket({
      scope: "fixture-scope",
      model_route_ids,
      templates: structuredClone(reversed),
    });
    expect(actual.manifest_digest).toBe(expected.manifest_digest);
    expect(actual.plan.digest).toBe(expected.plan.digest);
    expect(actual.templates.map((template) => template.seed_id)).toEqual(
      expected.templates.map((template) => template.seed_id),
    );
    expect(actual.bindings).toEqual(expected.bindings);
    expect(actual.draft).toEqual(expected.draft);
  });

  it("the manifest digest does not depend on template order", () => {
    const reversed = [...platformRoomSeedsV1.templates].reverse();
    expect(platformSeedManifestDigest(reversed)).toBe(
      platformSeedManifestDigest(),
    );
  });
});
