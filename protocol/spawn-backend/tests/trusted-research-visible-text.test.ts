import { describe, expect, it } from "vitest";
import {
  researchPayloadSchema,
  researchSourceSchema,
} from "../src/trading/trusted-research-contracts";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];
const hash = `sha256:${"a".repeat(64)}`;
const semantic = {
  kind: "semantic" as const,
  asset_id: "asset_1",
  direction: 1 as const,
  cluster_id: "cluster_1",
  origin_id: "origin_1",
  independence_group: "group_1",
  text: "visible observation",
};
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
  source_universe: [],
  source_universe_hash: hash,
  gaps: ["missing venue"],
  exclusions: ["stale feed"],
};

describe("trusted research visible text", () => {
  it("accepts visible semantic text, gaps and exclusions", () => {
    expect(researchPayloadSchema.safeParse(semantic).success).toBe(true);
    expect(researchSourceSchema.safeParse(source).success).toBe(true);
  });

  it("refuses blank-rendering semantic text, gaps and exclusions", () => {
    for (const blank of BLANK) {
      expect(
        researchPayloadSchema.safeParse({ ...semantic, text: blank }).success,
      ).toBe(false);
      expect(
        researchSourceSchema.safeParse({ ...source, gaps: [blank] }).success,
      ).toBe(false);
      expect(
        researchSourceSchema.safeParse({ ...source, exclusions: [blank] }).success,
      ).toBe(false);
    }
  });
});
