import { describe, expect, it } from "vitest";
import {
  memeLook,
  memeLookCatalogue,
  retainedMemeLookCatalogue,
} from "../../src/api/memeLookSchemas";

function baseLook() {
  return {
    look_id: "classic",
    name: "Classic",
    prompt: "Make a classic meme.",
    products: ["meme_pack"] as const,
    sample: {
      url: "/meme-looks/classic.png",
      alt: "Classic look sample",
      provenance: "curated" as const,
    },
  };
}

describe("memeLook name and sample alt blank-rendering guards", () => {
  it("rejects a look name or sample alt made only of blank-rendering fillers", () => {
    // U+2800 (Braille blank), U+115F/U+1160/U+3164/U+FFA0 (Hangul fillers)
    // are not whitespace, so trim().min(1) accepts them — yet they render
    // as nothing, so a look with such a name shows up as a blank entry in
    // the catalogue UI and a sample with such an alt carries no alt text.
    // Same gap fixed for model labels in #1076/#1078/#1080/#1113 and for
    // commissioning text in #1153.
    const blankOnly = [
      "\u2800",
      "\u115F",
      "\u1160",
      "\u3164",
      "\uFFA0",
      " \u2800 ",
      "\u2800\u115F",
      // U+0085 (NEXT LINE) is Unicode White_Space but JavaScript trim()
      // does not strip it, so a filler + NEL name survived the guard
      // (same hole the DasRasyo review on #1157 found in the affiliate
      // creative guard).
      "\u2800\u0085",
      "\u0085",
      "\u0007",
      "\uFFF9",
      "\u{13430}",
    ];
    for (const bad of blankOnly) {
      expect(
        memeLook.safeParse({ ...baseLook(), name: bad }).success,
        `name ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        memeLook.safeParse({
          ...baseLook(),
          sample: { ...baseLook().sample, alt: bad },
        }).success,
        `alt ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        memeLookCatalogue.safeParse({
          schema: "spawn.meme-looks.v1",
          looks: [{ ...baseLook(), name: bad }],
          default_look_ids: ["classic"],
        }).success,
        `catalogue name ${JSON.stringify(bad)}`,
      ).toBe(false);
    }
  });
  it("accepts visible text that merely contains a filler, unchanged", () => {
    const parsed = memeLook.safeParse({
      ...baseLook(),
      name: "Classic \u2800 look",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.name).toBe("Classic \u2800 look");
    // U+11FF is HANGUL JONGSEONG SSANGNIEUN — a real trailing consonant
    // that renders visibly in isolation, not a filler — so it is accepted
    // (same lesson as the dd12m54 review on #1153).
    const consonant = memeLook.safeParse({ ...baseLook(), name: "\u11FF" });
    expect(consonant.success).toBe(true);
    if (consonant.success) expect(consonant.data.name).toBe("\u11FF");
  });
  it("rejects a look prompt made only of blank-rendering fillers", () => {
    // Same gap as name/alt (#1154): trim().min(1) accepts a prompt that
    // renders as nothing, so the look carries no generation instruction.
    const blankOnly = [
      "\u2800",
      "\u115F",
      "\u1160",
      "\u3164",
      "\uFFA0",
      " \u2800 ",
      "\u2800\u115F",
    ];
    for (const bad of blankOnly) {
      expect(
        memeLook.safeParse({ ...baseLook(), prompt: bad }).success,
        `prompt ${JSON.stringify(bad)}`,
      ).toBe(false);
    }
  });
  it("accepts a prompt with visible text that merely contains a filler, unchanged", () => {
    const parsed = memeLook.safeParse({
      ...baseLook(),
      prompt: "Make a classic \u2800 meme.",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.prompt).toBe("Make a classic \u2800 meme.");
  });
  it("preserves a retained look whose prompt is only a blank-rendering character", () => {
    const parsed = retainedMemeLookCatalogue.parse({
      schema: "spawn.meme-looks.v1",
      looks: [{ ...baseLook(), prompt: "\u2800" }],
      default_look_ids: ["classic"],
    });
    expect(parsed.schema).toBe("spawn.meme-looks.v1");
    expect(parsed.default_look_ids).toEqual(["classic"]);
    expect(parsed.looks[0].prompt).toBe("\u2800");
    expect(parsed.looks[0].name).toBe("Classic");
    expect(
      memeLookCatalogue.safeParse({
        schema: "spawn.meme-looks.v1",
        looks: [{ ...baseLook(), prompt: "\u2800" }],
        default_look_ids: ["classic"],
      }).success,
    ).toBe(false);
  });
  it("rejects duplicate look names, case- and NFC-folded", () => {
    const catalogue = (secondName: string) => ({
      schema: "spawn.meme-looks.v1",
      looks: [
        { ...baseLook(), name: "Reaction meme" },
        { ...baseLook(), look_id: "classic_two", name: secondName },
      ],
      default_look_ids: ["classic"],
    });
    for (const bad of ["Reaction meme", "REACTION MEME"])
      expect(memeLookCatalogue.safeParse(catalogue(bad)).success).toBe(false);
    const composed = {
      ...catalogue("Deep-fried"),
      looks: [
        { ...baseLook(), name: "Caf\u00e9" },
        { ...baseLook(), look_id: "classic_two", name: "Cafe\u0301" },
      ],
    };
    expect(memeLookCatalogue.safeParse(composed).success).toBe(false);
    // Control: distinct names parse.
    expect(memeLookCatalogue.safeParse(catalogue("Deep-fried")).success).toBe(true);
  });
  it("rejects duplicate look names that only render differently", () => {
    const catalogue = (firstName: string, secondName: string) => ({
      schema: "spawn.meme-looks.v1",
      looks: [
        { ...baseLook(), name: firstName },
        { ...baseLook(), look_id: "classic_two", name: secondName },
      ],
      default_look_ids: ["classic"],
    });
    // A whitespace run renders as one space in a listing, and
    // toLowerCase does not fold ß to ss or the ﬃ ligature to ffi, so
    // each pair below is one display name written two ways.
    for (const [first, second] of [
      ["Deepfried", "Deep\u200bfried"],
      ["Deep fried", "Deep\u00ad fried"],
      ["Deep fried", "Deep fried\uFFF9"],
      ["Deep fried", "\uFFFBDeep fried"],
      ["Deep fried", "Deep fried\u{13430}"],
      ["Deep fried", "Deep\u{1343F} fried"],
      ["Deep fried", "Deep  fried"],
      ["Deep fried", "Deep\tfried"],
      ["STRASSE", "straße"],
      ["FFI look", "ﬃ look"],
      ["Deep fried", "\uFF24\uFF45\uFF45\uFF50 fried"],
      ["Look 1", "Look \u2460"],
      // NFKC expands ½ to 1 + U+2044 + 2 and leaves the keycap
      // enclosing mark U+20E3 behind; both still read as the plain name.
      ["Look 1/2", "Look \u00bd"],
      ["Look 1", "Look 1\ufe0f\u20e3"],
    ])
      expect(
        memeLookCatalogue.safeParse(catalogue(first, second)).success,
        `${JSON.stringify(first)} vs ${JSON.stringify(second)}`,
      ).toBe(false);
    // Control: a hyphen is visible, so these stay two names.
    expect(
      memeLookCatalogue.safeParse(catalogue("Deep fried", "Deep-fried"))
        .success,
    ).toBe(true);
    // Different quantities stay two names: NFKC alone expands the
    // mixed number 1\u00BD to 11\u20442 and folds x\u00B2 and
    // x\u2082 both to x2.
    for (const [first, second] of [
      ["Look 1\u00BD", "Look 11/2"],
      ["Look x\u00B2", "Look x\u2082"],
      ["Look \u2460\u00BD", "Look 11/2"],
      ["Look 1\ufe0f\u20e3\u00BD", "Look 11/2"],
      ["Look A\u1d40", "Look AT"],
      ["Look x\u1d4f", "Look xk"],
    ])
      expect(
        memeLookCatalogue.safeParse(catalogue(first, second)).success,
        `${JSON.stringify(first)} vs ${JSON.stringify(second)}`,
      ).toBe(true);
    // A circled or keycap whole digit is the same mixed number.
    for (const whole of ["\u2460", "1\ufe0f\u20e3"])
      expect(
        memeLookCatalogue.safeParse(
          catalogue(`Look ${whole}\u00BD`, "Look 1\u00BD"),
        ).success,
      ).toBe(false);
    // Circled zero U+24EA is outside circled 1-20: ①⓪½ is 10½.
    expect(
      memeLookCatalogue.safeParse(
        catalogue("Look \u2460\u24ea\u00BD", "Look 10\u00BD"),
      ).success,
    ).toBe(false);
    expect(
      memeLookCatalogue.safeParse(
        catalogue("Look \u2460\u24ea\u00BD", "Look 101/2"),
      ).success,
    ).toBe(true);
    expect(
      memeLookCatalogue.safeParse(catalogue("Look 1\u22152", "Look 1/2"))
        .success,
    ).toBe(false);
  });
  it("keeps retained catalogues with duplicate or legacy blank names readable", () => {
    const duplicate = {
      schema: "spawn.meme-looks.v1",
      looks: [
        { ...baseLook(), name: "Reaction meme" },
        { ...baseLook(), look_id: "classic_two", name: "REACTION MEME" },
      ],
      default_look_ids: ["classic"],
    };
    expect(memeLookCatalogue.safeParse(duplicate).success).toBe(false);
    expect(retainedMemeLookCatalogue.safeParse(duplicate).success).toBe(true);
    const legacyBlank = {
      schema: "spawn.meme-looks.v1",
      looks: [
        { ...baseLook(), name: "\u2800" },
        { ...baseLook(), look_id: "classic_two", name: "\u115F" },
      ],
      default_look_ids: ["classic"],
    };
    const parsed = retainedMemeLookCatalogue.parse(legacyBlank);
    expect(parsed.looks.map((look) => look.name)).toEqual([
      "Untitled look",
      "Untitled look",
    ]);
    expect(memeLookCatalogue.safeParse(legacyBlank).success).toBe(false);
    expect(memeLookCatalogue.safeParse(parsed).success).toBe(false);
    expect(
      retainedMemeLookCatalogue.safeParse({
        ...duplicate,
        looks: [baseLook(), { ...baseLook(), name: "Other" }],
      }).success,
    ).toBe(false);
    expect(
      retainedMemeLookCatalogue.safeParse({
        ...duplicate,
        default_look_ids: ["missing_look"],
      }).success,
    ).toBe(false);
  });
});
