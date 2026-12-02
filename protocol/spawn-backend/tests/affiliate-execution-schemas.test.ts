import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  affiliateCreativeCommand,
  affiliateCreativeFingerprint,
  affiliateCreativeRetirementKey,
  type AffiliateCreativeCommand,
  type AffiliateCreativePending,
} from "../../src/api/affiliateExecutionSchemas";

const digestA = `sha256:${"a".repeat(64)}`;
const digestB = `sha256:${"b".repeat(64)}`;

const validCommand: AffiliateCreativeCommand = {
  campaign_revision: 1,
  campaign_definition_hash: digestA,
  expected_room_revision: 2,
  creative: {
    name: "Launch clip",
    hook: "See how it works",
    visual_direction: "Clean studio framing",
    call_to_action: "Try it today",
    claim_ids: ["claim_1", "claim_2"],
    reference_pattern: null,
  },
  generation: {
    recipe_id: "recipe_1",
    role_id: "role_1",
    reference_artifact_id: null,
  },
  disclosure: "Sponsored partner creative",
  audio: "source",
};

const validPending: AffiliateCreativePending = {
  version: 1,
  campaign_id: "camp_1",
  key: "pending_key_1",
  request_hash: digestB,
};

describe("affiliateExecutionSchemas guards", () => {
  it("rejects duplicate claim_ids in affiliateCreativeCommand", () => {
    const duplicate = {
      ...validCommand,
      creative: {
        ...validCommand.creative,
        claim_ids: ["claim_1", "claim_1"],
      },
    };
    expect(affiliateCreativeCommand.safeParse(duplicate).success).toBe(false);
  });

  it("validates room and campaign in affiliateCreativeFingerprint to prevent malformed/colliding inputs", () => {
    for (const [room, campaign] of [
      ["", "camp_1"],
      ["room_1", ""],
      ["../escape", "camp_1"],
      ["room_1", "camp 1"],
      [undefined, "camp_1"],
      [null, "camp_1"],
      ["room_1", undefined],
      ["room_1", null],
    ] as const) {
      expect(() =>
        affiliateCreativeFingerprint(
          room as unknown as string,
          campaign as unknown as string,
          validCommand,
        ),
      ).toThrow(z.ZodError);
    }
  });

  it("validates pending record in affiliateCreativeRetirementKey via affiliateCreativePending", () => {
    for (const bad of [
      null,
      undefined,
      { ...validPending, version: 2 },
      { ...validPending, campaign_id: "" },
      { ...validPending, key: "bad key!" },
      { ...validPending, request_hash: "not-a-sha256" },
      { ...validPending, extra: true },
      { version: 1, campaign_id: undefined, key: undefined, request_hash: undefined },
    ]) {
      expect(() =>
        affiliateCreativeRetirementKey(bad as unknown as AffiliateCreativePending),
      ).toThrow(z.ZodError);
    }
  });

  it("computes deterministic fingerprint and retirement key for valid inputs", () => {
    const fp1 = affiliateCreativeFingerprint("room.1:alpha", "camp_1", validCommand);
    const fp2 = affiliateCreativeFingerprint("room.1:alpha", "camp_1", validCommand);
    expect(fp1).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(fp1).toBe(fp2);

    const key1 = affiliateCreativeRetirementKey(validPending);
    const key2 = affiliateCreativeRetirementKey(validPending);
    expect(key1).toMatch(/^retire_[a-f0-9]{64}$/);
    expect(key1).toBe(key2);
  });
});
