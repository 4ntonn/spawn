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

  it("normalizes a retained look whose prompt is only a blank-rendering character", () => {
    const parsed = retainedMemeLookCatalogue.parse({
      schema: "spawn.meme-looks.v1",
      looks: [{ ...baseLook(), prompt: "\u2800" }],
      default_look_ids: ["classic"],
    });
    expect(parsed.schema).toBe("spawn.meme-looks.v1");
    expect(parsed.default_look_ids).toEqual(["classic"]);
    expect(parsed.looks[0].prompt).toBe(
      "Create a meme from the reference image.",
    );
    expect(parsed.looks[0].name).toBe("Classic");
    // Intended compatibility policy, stated explicitly: a retained room keeps
    // decoding with the legacy blank prompt normalized to a visible fallback,
    // while a fresh write with the same blank-only prompt is still rejected.
    expect(
      memeLookCatalogue.safeParse({
        schema: "spawn.meme-looks.v1",
        looks: [{ ...baseLook(), prompt: "\u2800" }],
        default_look_ids: ["classic"],
      }).success,
    ).toBe(false);
  });
});
