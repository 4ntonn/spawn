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

describe("memeLook lone combining marks", () => {
  it("rejects a name, prompt or sample alt made only of lone combining marks", () => {
    // Mn/Me marks with no base character render as nothing of their own,
    // are not Default_Ignorable_Code_Point, and survive trim(), so the
    // blank-rendering guard alone accepted them.
    const loneMarks = [
      "\u0301",
      "\u20d0",
      "\u0301\u093c",
      " \u0301 ",
      "\u0301\u2800",
    ];
    for (const bad of loneMarks) {
      expect(
        memeLook.safeParse({ ...baseLook(), name: bad }).success,
        `name ${JSON.stringify(bad)}`,
      ).toBe(false);
      expect(
        memeLook.safeParse({ ...baseLook(), prompt: bad }).success,
        `prompt ${JSON.stringify(bad)}`,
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

  it("accepts marks on a visible base, stored unchanged", () => {
    const parsed = memeLook.safeParse({
      ...baseLook(),
      name: "cafe\u0301 look",
      prompt: "Make a cafe\u0301 meme.",
      sample: { ...baseLook().sample, alt: "cafe\u0301 sample" },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.name).toBe("cafe\u0301 look");
      expect(parsed.data.prompt).toBe("Make a cafe\u0301 meme.");
      expect(parsed.data.sample?.alt).toBe("cafe\u0301 sample");
    }
  });

  it("normalizes a legacy lone-mark label on retained read instead of stranding the room", () => {
    const parsed = retainedMemeLookCatalogue.parse({
      schema: "spawn.meme-looks.v1",
      looks: [
        {
          ...baseLook(),
          name: "\u0301",
          sample: { ...baseLook().sample, alt: "\u20d0" },
        },
      ],
      default_look_ids: ["classic"],
    });
    expect(parsed.looks[0].name).toBe("Untitled look");
    expect(parsed.looks[0].sample?.alt).toBe("Untitled look");
  });
});
