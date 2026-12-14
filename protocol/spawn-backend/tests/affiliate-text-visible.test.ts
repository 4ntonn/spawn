import { describe, expect, it } from "vitest";
import {
  affiliateCreativeCommand,
  type AffiliateCreativeCommand,
} from "../../src/api/affiliateExecutionSchemas";

const digest = `sha256:${"a".repeat(64)}`;
const validCommand: AffiliateCreativeCommand = {
  campaign_revision: 1,
  campaign_definition_hash: digest,
  expected_room_revision: 2,
  creative: {
    name: "Launch clip",
    hook: "See how it works",
    visual_direction: "Clean studio framing",
    call_to_action: "Try it today",
    claim_ids: ["claim_1"],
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

describe("affiliate creative text must be visible", () => {
  it("accepts visible disclosure and hook text", () => {
    expect(affiliateCreativeCommand.safeParse(validCommand).success).toBe(true);
  });

  it("rejects a control-only disclosure", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      disclosure: "\u0007",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an annotation-only disclosure", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      disclosure: "\uFFF9",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a control-only hook", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      creative: { ...validCommand.creative, hook: "\u0000\u0007" },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects bidi, control and lone-surrogate characters embedded in visible text", () => {
    // Each value contains plenty of visible text, so the blank-rendering
    // guard alone accepts it; the embedded character is what must refuse.
    for (const disclosure of [
      "Sponsored\u202E partner creative",
      "Sponsored\u2066 partner creative",
      "Sponsored\u0007 partner creative",
      "Sponsored\u0085 partner creative",
      "Sponsored\uD800 partner creative",
    ]) {
      expect(
        affiliateCreativeCommand.safeParse({ ...validCommand, disclosure })
          .success,
      ).toBe(false);
    }
    expect(
      affiliateCreativeCommand.safeParse({
        ...validCommand,
        creative: { ...validCommand.creative, name: "Launch\u202Eclip" },
      }).success,
    ).toBe(false);
  });

  it("accepts ordinary prose whitespace in visible text", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      creative: {
        ...validCommand.creative,
        visual_direction: "Clean studio framing.\n\tSecond line.",
      },
    });
    expect(parsed.success).toBe(true);
  });
});
