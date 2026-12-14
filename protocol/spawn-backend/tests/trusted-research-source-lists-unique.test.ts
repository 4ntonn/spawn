import { describe, expect, it } from "vitest";
import { researchSourceSchema } from "../src/trading/trusted-research-contracts";

const hash = `sha256:${"a".repeat(64)}`;
const source = {
  provider_id: "authored_observation_fixture" as const,
  account_ref: "fixture_account" as const,
  account_authentication: "unqualified_fixture" as const,
  destination_profile_id: "fixture_local_observation_v1" as const,
  operation_id: "read_authored_observation_v1" as const,
  producer_policy_hash: hash,
  request_hash: hash,
  receipt_id: null,
  rights_hash: hash,
  rights_version: 1,
  source_universe: ["source-0", "source-1"],
  source_universe_hash: hash,
  gaps: ["missing venue"],
  exclusions: ["stale feed"],
};

describe("trusted research source lists", () => {
  it("accepts distinct universe, gap and exclusion entries", () => {
    expect(researchSourceSchema.safeParse(source).success).toBe(true);
  });

  it("refuses the same universe, gap or exclusion entry twice", () => {
    expect(
      researchSourceSchema.safeParse({
        ...source,
        source_universe: ["source-0", "source-0"],
      }).success,
    ).toBe(false);
    expect(
      researchSourceSchema.safeParse({ ...source, gaps: ["missing venue", "missing venue"] })
        .success,
    ).toBe(false);
    expect(
      researchSourceSchema.safeParse({
        ...source,
        exclusions: ["stale feed", "stale feed"],
      }).success,
    ).toBe(false);
  });
});
