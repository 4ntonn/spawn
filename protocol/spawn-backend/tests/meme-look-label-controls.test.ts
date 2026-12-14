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

function catalogue(look: ReturnType<typeof baseLook>) {
  return {
    schema: "spawn.meme-looks.v1" as const,
    looks: [look],
    default_look_ids: ["classic"],
  };
}

// Embedded spoofing/unencodable characters in a single-line display label.
// The blank-rendering guard only refused labels made only of invisible
// characters, so each of these parsed on a fresh write before the label
// guard: a bidi override reorders the listing against the stored text, a
// control or line separator fakes a second line, and a lone surrogate has
// no UTF-8 encoding.
const spoofedLabels = [
  "Classic\u202Elook", // bidi override
  "Classic\u2066look", // bidi isolate
  "Classic\u200Blook", // zero-width space (Cf)
  "Classic\uFEFFlook", // BOM / zero-width no-break space (Cf)
  "Classic\u0007look", // BEL control
  "Deep\tfried", // tab in a single-line name
  "Classic\nlook", // newline in a single-line name
  "Classic\u2028look", // line separator
  "Classic\uD800look", // lone high surrogate
  "Classic\uDC00look", // lone low surrogate
];

describe("memeLook name and sample alt label controls", () => {
  it("rejects bidi, format, control and lone-surrogate characters in name and alt on fresh writes", () => {
    for (const bad of spoofedLabels) {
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
        memeLookCatalogue.safeParse(catalogue({ ...baseLook(), name: bad }))
          .success,
        `catalogue name ${JSON.stringify(bad)}`,
      ).toBe(false);
    }
  });

  it("still accepts ZWNJ/ZWJ script shaping and ordinary visible labels unchanged", () => {
    const persian = memeLook.safeParse({
      ...baseLook(),
      name: "گزارش پژوهش‌گران",
      sample: { ...baseLook().sample, alt: "نمونه پژوهش‌گران" },
    });
    expect(persian.success).toBe(true);
    if (persian.success) {
      expect(persian.data.name).toBe("گزارش پژوهش‌گران");
      expect(persian.data.sample?.alt).toBe("نمونه پژوهش‌گران");
    }
    const plain = memeLook.safeParse(baseLook());
    expect(plain.success).toBe(true);
    if (plain.success) expect(plain.data).toEqual(baseLook());
  });

  it("keeps the generation prompt grammar: multiline prompt text still parses", () => {
    const parsed = memeLook.safeParse({
      ...baseLook(),
      prompt: "Make a classic meme.\nNo text.",
    });
    expect(parsed.success).toBe(true);
  });

  it("strips the refused characters from legacy labels on retained read instead of stranding the room", () => {
    const retained = retainedMemeLookCatalogue.parse(
      catalogue({
        ...baseLook(),
        name: "Deep\tfried\u202E",
        sample: { ...baseLook().sample, alt: "Classic\uD800 look" },
      }),
    );
    expect(retained.looks[0]!.name).toBe("Deep fried");
    expect(retained.looks[0]!.sample?.alt).toBe("Classic look");
  });

  it("falls back to a visible label when stripping leaves nothing visible", () => {
    const retained = retainedMemeLookCatalogue.parse(
      catalogue({
        ...baseLook(),
        name: "\u202E\u0007",
        sample: { ...baseLook().sample, alt: "\uD800" },
      }),
    );
    expect(retained.looks[0]!.name).toBe("Untitled look");
    expect(retained.looks[0]!.sample?.alt).toBe("Untitled look");
  });

  it("returns a healthy retained catalogue byte-for-byte unchanged", () => {
    const original = catalogue(baseLook());
    const encoded = JSON.stringify(original);
    expect(JSON.stringify(retainedMemeLookCatalogue.parse(original))).toBe(
      encoded,
    );
  });
});
