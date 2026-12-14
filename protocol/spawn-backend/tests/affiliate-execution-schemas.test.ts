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

  it("rejects creative text made only of blank-rendering fillers", () => {
    // U+2800 (Braille blank), U+115F/U+1160/U+3164/U+FFA0 (Hangul fillers)
    // are not whitespace, so trim().min(1) accepts them — yet they render
    // as nothing, so an affiliate creative with such a name, hook, call to
    // action or disclosure shows up as a blank ad. Same gap fixed for model
    // labels in #1076/#1078/#1080/#1113, commissioning text in #1153 and
    // meme look labels in #1154.
    const blankOnly = [
      "\u2800",
      "\u115F",
      "\u1160",
      "\u3164",
      "\uFFA0",
      " \u2800 ",
      "\u2800\u115F",
      // U+0085 (NEXT LINE) is Unicode White_Space but JavaScript trim()
      // does not strip it, so a filler + NEL disclosure survived the guard
      // (DasRasyo review on #1157).
      "\u2800\u0085",
      "\u0085",
    ];
    for (const bad of blankOnly) {
      expect(
        affiliateCreativeCommand.safeParse({
          ...validCommand,
          creative: { ...validCommand.creative, name: bad },
        }).success,
        `name ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        affiliateCreativeCommand.safeParse({
          ...validCommand,
          creative: { ...validCommand.creative, hook: bad },
        }).success,
        `hook ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        affiliateCreativeCommand.safeParse({
          ...validCommand,
          creative: { ...validCommand.creative, call_to_action: bad },
        }).success,
        `call_to_action ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        affiliateCreativeCommand.safeParse({
          ...validCommand,
          disclosure: bad,
        }).success,
        `disclosure ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        affiliateCreativeCommand.safeParse({
          ...validCommand,
          creative: {
            ...validCommand.creative,
            reference_pattern: { reference_id: "ref_1", summary: bad },
          },
        }).success,
        `reference summary ${JSON.stringify(bad)}`,
      ).toBe(false);
    }
  });

  it("accepts visible text that merely contains a filler, unchanged", () => {
    const parsed = affiliateCreativeCommand.safeParse({
      ...validCommand,
      creative: { ...validCommand.creative, hook: "See \u2800 how it works" },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.creative.hook).toBe("See \u2800 how it works");
    // U+11FF is HANGUL JONGSEONG SSANGNIEUN — a real trailing consonant
    // that renders visibly in isolation, not a filler — so it is accepted
    // (same lesson as the dd12m54 review on #1153).
    const consonant = affiliateCreativeCommand.safeParse({
      ...validCommand,
      creative: { ...validCommand.creative, name: "\u11FF" },
    });
    expect(consonant.success).toBe(true);
    if (consonant.success) expect(consonant.data.creative.name).toBe("\u11FF");
  });

  it("rejects creative text made only of lone combining marks", () => {
    // Mn/Me marks with no base character render as nothing (or a dotted
    // circle in some fonts), yet they are neither whitespace nor
    // Default_Ignorable, so the blank-rendering guard accepted a name,
    // hook or disclosure of only U+0301 / U+20D0.
    for (const bad of ["\u0301", "\u20D0", "\u0301\u20D0", " \u0301 ", "\u2800\u0301"]) {
      for (const mutate of [
        (c: AffiliateCreativeCommand) => ({ ...c, creative: { ...c.creative, name: bad } }),
        (c: AffiliateCreativeCommand) => ({ ...c, creative: { ...c.creative, hook: bad } }),
        (c: AffiliateCreativeCommand) => ({ ...c, disclosure: bad }),
        (c: AffiliateCreativeCommand) => ({
          ...c,
          creative: { ...c.creative, reference_pattern: { reference_id: "ref_1", summary: bad } },
        }),
      ]) {
        expect(affiliateCreativeCommand.safeParse(mutate(validCommand)).success, JSON.stringify(bad)).toBe(false);
      }
    }
    // Marks attached to a base character are real text, stored unchanged;
    // a spacing mark (Mc, U+093E) renders visibly and is not stripped.
    for (const good of ["Cafe\u0301", "\u0915\u093E", "\u093E"]) {
      const parsed = affiliateCreativeCommand.safeParse({
        ...validCommand,
        creative: { ...validCommand.creative, name: good },
      });
      expect(parsed.success, JSON.stringify(good)).toBe(true);
      if (parsed.success) expect(parsed.data.creative.name).toBe(good);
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
