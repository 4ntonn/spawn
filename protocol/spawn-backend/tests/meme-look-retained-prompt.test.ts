import { describe, expect, it } from "vitest";
import {
  memeLook,
  memeLookCatalogue,
  resolveMemeLookCatalogue,
  retainedMemeLookCatalogue,
} from "../../src/api/memeLookSchemas";
import { config, room } from "../../src/api/roomSchemas";

const catalogue = (prompt: string) => ({
  schema: "spawn.meme-looks.v1" as const,
  looks: [
    {
      look_id: "classic",
      name: "Classic",
      prompt,
      products: ["meme_pack"] as const,
      sample: {
        url: "/meme-looks/classic.png",
        alt: "Classic look sample",
        provenance: "curated" as const,
      },
    },
  ],
  default_look_ids: ["classic"],
});

const storedRoom = (memeLooks: ReturnType<typeof catalogue>) => ({
  room_id: "room-1",
  project_id: "proj-1",
  revision: 3,
  kind: "video" as const,
  name: "Retained meme room",
  description: "",
  visibility: "private" as const,
  brief: "",
  config: {
    kind: "video" as const,
    tool: "memes" as const,
    meme_looks: memeLooks,
    storyboard: "",
    shots: [],
  },
  roles: [],
  context: [],
  linked_tasks: [],
  artifacts: [],
  capabilities: [],
  session: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
});

const legacyPrompts = [
  { label: "lone combining marks", prompt: "\u0301\u20dd" },
  { label: "Braille blank", prompt: "\u2800" },
  { label: "Hangul choseong filler", prompt: "\u115F" },
  { label: "Hangul jungseong filler", prompt: "\u1160" },
  { label: "Hangul compatibility filler", prompt: "\u3164" },
  { label: "halfwidth Hangul filler", prompt: "\uFFA0" },
  { label: "zero-width marks", prompt: "\u200B\u200C\u200D" },
  { label: "mixed blank-rendering marks", prompt: "\u2800\u115F" },
  { label: "maximum-length retained prompt", prompt: "\u2800".repeat(600) },
];

describe("retained meme prompt compatibility", () => {
  it.each(legacyPrompts)(
    "preserves $label through every retained reader while rejecting a fresh write",
    ({ prompt }) => {
      const original = catalogue(prompt);
      const encoded = JSON.stringify(original);
      const retained = retainedMemeLookCatalogue.parse(original);
      const savedRoom = storedRoom(original);
      const savedRoomBytes = JSON.stringify(savedRoom);
      const parsedRoom = room.parse(savedRoom);
      const resolved = resolveMemeLookCatalogue(parsedRoom.config);

      expect(retained).toEqual(original);
      expect(retained.looks[0]!.prompt).toBe(prompt);
      expect(JSON.stringify(retained)).toBe(encoded);
      expect(config.parse(savedRoom.config)).toEqual(savedRoom.config);
      expect(parsedRoom).toEqual(savedRoom);
      expect(resolved).toEqual(original);
      expect(JSON.stringify(resolved)).toBe(encoded);
      expect(retainedMemeLookCatalogue.parse(retained)).toEqual(original);
      expect(JSON.stringify(savedRoom)).toBe(savedRoomBytes);
      expect(memeLook.safeParse(original.looks[0]).success).toBe(false);
      expect(memeLookCatalogue.safeParse(original).success).toBe(false);
    },
  );

  it("keeps the previous trimming behavior without replacing prompt content", () => {
    const padded = catalogue(" \t\u2800\n");
    const before = JSON.stringify(padded);
    expect(retainedMemeLookCatalogue.parse(padded).looks[0]!.prompt).toBe("\u2800");
    expect(JSON.stringify(padded)).toBe(before);
    expect(
      retainedMemeLookCatalogue.parse(catalogue("\u0085")).looks[0]!.prompt,
    ).toBe("\u0085");
  });

  it("preserves visible generation text and serialized catalogue hash input", () => {
    const original = catalogue("Make a classic \u2800 meme with \u11FF.");
    const encoded = JSON.stringify(original);
    expect(JSON.stringify(memeLookCatalogue.parse(original))).toBe(encoded);
    expect(JSON.stringify(retainedMemeLookCatalogue.parse(original))).toBe(encoded);
    expect(
      JSON.stringify(resolveMemeLookCatalogue(storedRoom(original).config)),
    ).toBe(encoded);
  });

  it("keeps the existing label fallback without substituting a generation prompt", () => {
    const original = catalogue("\u2800");
    original.looks[0]!.name = "\u115F";
    original.looks[0]!.sample.alt = "\u3164";
    const encoded = JSON.stringify(original);
    const retained = retainedMemeLookCatalogue.parse(original);

    expect(retained.looks[0]!.name).toBe("Untitled look");
    expect(retained.looks[0]!.sample?.alt).toBe("Untitled look");
    expect(retained.looks[0]!.prompt).toBe("\u2800");
    expect(JSON.stringify(original)).toBe(encoded);
    expect(memeLookCatalogue.safeParse(original).success).toBe(false);
  });

  it.each([
    { label: "missing", prompt: undefined },
    { label: "null", prompt: null },
    { label: "non-string", prompt: 42 },
    { label: "empty", prompt: "" },
    { label: "only trimmed whitespace", prompt: " \t\n" },
    { label: "overlong visible", prompt: "x".repeat(601) },
    { label: "overlong blank-rendering", prompt: "\u2800".repeat(601) },
  ])("rejects a $label prompt that the old grammar did not admit", ({ prompt }) => {
    const original = catalogue("Original generation instruction.");
    const invalid = {
      ...original,
      looks: [{ ...original.looks[0]!, prompt }],
    };
    expect(retainedMemeLookCatalogue.safeParse(invalid).success).toBe(false);
    expect(memeLookCatalogue.safeParse(invalid).success).toBe(false);
  });

  it.each([
    { label: "empty", name: "" },
    { label: "only trimmed whitespace", name: " \t\n" },
    { label: "overlong blank-rendering", name: "\u2800".repeat(33) },
    { label: "overlong with stripped control", name: `${"x".repeat(33)}\u202E` },
  ])("rejects a $label look name that the old grammar did not admit", ({ name }) => {
    const original = catalogue("Original generation instruction.");
    const invalid = {
      ...original,
      looks: [{ ...original.looks[0]!, name }],
    };
    expect(retainedMemeLookCatalogue.safeParse(invalid).success).toBe(false);
    expect(memeLookCatalogue.safeParse(invalid).success).toBe(false);
  });

  it.each([
    { label: "empty", alt: "" },
    { label: "only trimmed whitespace", alt: " \t\n" },
    { label: "overlong blank-rendering", alt: "\u2800".repeat(161) },
    { label: "overlong with stripped control", alt: `${"x".repeat(161)}\u202E` },
  ])("rejects a $label sample alt that the old grammar did not admit", ({ alt }) => {
    const original = catalogue("Original generation instruction.");
    const invalid = {
      ...original,
      looks: [{ ...original.looks[0]!, sample: { ...original.looks[0]!.sample, alt } }],
    };
    expect(retainedMemeLookCatalogue.safeParse(invalid).success).toBe(false);
    expect(memeLookCatalogue.safeParse(invalid).success).toBe(false);
  });

  it("still normalizes maximum-length legacy blank labels and control-only labels", () => {
    const original = catalogue("Original generation instruction.");
    original.looks[0]!.name = "\u2800".repeat(32);
    original.looks[0]!.sample.alt = "\u2800".repeat(160);
    const maxRetained = retainedMemeLookCatalogue.parse(original);
    expect(maxRetained.looks[0]!.name).toBe("Untitled look");
    expect(maxRetained.looks[0]!.sample?.alt).toBe("Untitled look");

    const bidiOnly = catalogue("Original generation instruction.");
    bidiOnly.looks[0]!.name = "\u202E";
    bidiOnly.looks[0]!.sample.alt = "\u202E";
    const bidiRetained = retainedMemeLookCatalogue.parse(bidiOnly);
    expect(bidiRetained.looks[0]!.name).toBe("Untitled look");
    expect(bidiRetained.looks[0]!.sample?.alt).toBe("Untitled look");
  });

  it("retains catalogue uniqueness, default membership, bounds and strict fields", () => {
    const original = catalogue("\u2800");
    const invalidCatalogues = [
      { ...original, looks: [original.looks[0], original.looks[0]] },
      { ...original, default_look_ids: ["missing"] },
      { ...original, default_look_ids: ["classic", "classic"] },
      { ...original, default_look_ids: [] },
      { ...original, looks: [] },
      {
        ...original,
        looks: Array.from({ length: 13 }, (_, i) => ({
          ...original.looks[0]!,
          look_id: i === 0 ? "classic" : `look_${i}`,
        })),
      },
      { ...original, unexpected: true },
      { ...original, looks: [{ ...original.looks[0]!, unexpected: true }] },
      { ...original, looks: [{ ...original.looks[0]!, products: ["meme_pack", "meme_pack"] }] },
    ];
    for (const invalid of invalidCatalogues) {
      expect(retainedMemeLookCatalogue.safeParse(invalid).success).toBe(false);
    }
  });
});
