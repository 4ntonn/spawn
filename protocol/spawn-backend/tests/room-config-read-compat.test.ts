import { describe, expect, it } from "vitest";
import {
config,
researchConfigForWrite,
  room,
} from "../../src/api/roomSchemas";
import { memeLookCatalogue } from "../../src/api/memeLookSchemas";

// `room` and `config` are the shared room-read parser. CONTRIBUTING.md
// ("Configuration and transport boundaries", #19) keeps empty research and
// video drafts valid and leaves retained rooms over the 16-question /
// 32-shot write caps to the server's compatibility rules.

const shot = (n: number) => ({
  shot_id: `shot-${n}`,
  description: "Shot",
  duration_seconds: null,
});
const video = (count: number) => ({
  kind: "video" as const,
  storyboard: "",
  shots: Array.from({ length: count }, (_, i) => shot(i + 1)),
});
const research = (count: number) => ({
  kind: "research" as const,
  questions: Array.from({ length: count }, (_, i) => `Question ${i + 1}?`),
  citation_policy: "provided_sources_only" as const,
});

const readRoom = (roomConfig: ReturnType<typeof video> | ReturnType<typeof research>) => ({
  room_id: "room-1",
  project_id: "proj-1",
  revision: 3,
  kind: roomConfig.kind,
  name: "Draft room",
  description: "",
  visibility: "private" as const,
  brief: "",
  config: roomConfig,
  roles: [],
  context: [],
  linked_tasks: [],
  artifacts: [],
  capabilities: [],
  session: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
});

describe("room config read compatibility", () => {
  it("decodes an empty video draft and an empty research draft", () => {
    expect(config.safeParse(video(0)).success).toBe(true);
    expect(config.safeParse(research(0)).success).toBe(true);
    expect(room.safeParse(readRoom(video(0))).success).toBe(true);
    expect(room.safeParse(readRoom(research(0))).success).toBe(true);
  });

  it("decodes a retained room over the write caps", () => {
    expect(config.safeParse(video(33)).success).toBe(true);
    expect(config.safeParse(research(17)).success).toBe(true);
    expect(room.safeParse(readRoom(video(40))).success).toBe(true);
    expect(room.safeParse(readRoom(research(20))).success).toBe(true);
  });

  it("decodes a retained room with a blank-rendering-only research question", () => {
    // A room saved before the visible-text write rule (#1697) could carry
    // a question of only blank-rendering characters: the previous rule
    // accepted it, so the stored-room reader must keep accepting it, or
    // the whole room becomes unreadable (rndrntwrk review on #1697).
    // New writes reject the same question through
    // `researchConfigForWrite` (see room-schemas-guards.test.ts).
    const retained = (question: string) => ({
      ...research(1),
      questions: [question],
    });
    for (const blank of ["\u2800", "\u200B", "\u115F\u1160", " \u2800 "]) {
      expect(config.safeParse(retained(blank)).success).toBe(true);
      expect(room.safeParse(readRoom(retained(blank))).success).toBe(true);
      expect(researchConfigForWrite.safeParse(retained(blank)).success).toBe(
        false,
      );
    }
  });

  it("keeps the per-entry rules", () => {
    expect(
      config.safeParse({ ...video(0), shots: [shot(1), shot(1)] }).success,
    ).toBe(false);
    expect(
      config.safeParse({ ...video(0), shots: [{ ...shot(1), duration_seconds: 0 }] }).success,
    ).toBe(false);
    expect(
      config.safeParse({ ...research(0), questions: ["Why?", " Why? "] }).success,
    ).toBe(false);
    expect(config.safeParse({ ...research(0), questions: ["   "] }).success).toBe(false);
  });

  it("refuses shot ids and questions differing only in internal whitespace", () => {
    // backrooms/check.mjs keys shot ids and research questions after
    // trimming, NFC normalization and internal-whitespace collapsing
    // (#1572): "my shot" and "my  shot" are one id, and a question asked
    // with a double space or a tab is the same question. The room parser
    // must not admit a pair the template checker refuses.
    const shotWith = (shot_id: string) => ({ ...shot(1), shot_id });
    expect(
      config.safeParse({
        ...video(0),
        shots: [shotWith("my shot"), shotWith("my  shot")],
      }).success,
    ).toBe(false);
    expect(
      config.safeParse({
        ...video(0),
        shots: [shotWith("my shot"), shotWith("my\tshot")],
      }).success,
    ).toBe(false);
    expect(
      config.safeParse({
        ...research(0),
        questions: ["What is this?", "What  is this?"],
      }).success,
    ).toBe(false);
    expect(
      config.safeParse({
        ...research(0),
        questions: ["What is this?", "What\tis this?"],
      }).success,
    ).toBe(false);
    // Distinct entries still decode.
    expect(
      config.safeParse({
        ...video(0),
        shots: [shotWith("my shot"), shotWith("your shot")],
      }).success,
    ).toBe(true);
    expect(
      config.safeParse({
        ...research(0),
        questions: ["What is this?", "What is that?"],
      }).success,
    ).toBe(true);
  });

  it("decodes a retained room whose meme look labels render blank", () => {
    // A room saved before the visible-text guard (#1154) could carry a look
    // named "\u2800" or a sample alt of "\u115F": the base schema only
    // required trim().min(1), so both parsed. The stricter guard must not
    // strand that room on read — its labels normalize to a visible
    // fallback — while the strict catalogue schema still rejects the same
    // labels on write.
    const retainedLooks = (name: string, alt: string | null) => ({
      schema: "spawn.meme-looks.v1" as const,
      looks: [
        {
          look_id: "classic",
          name,
          prompt: "Make a classic meme.",
          products: ["meme_pack"] as const,
          sample:
            alt === null
              ? null
              : {
                  url: "/meme-looks/classic.png",
                  alt,
                  provenance: "curated" as const,
                },
        },
      ],
      default_look_ids: ["classic"],
    });
    const retainedRoom = (name: string, alt: string | null) => ({
      ...readRoom(video(1)),
      config: { ...video(1), meme_looks: retainedLooks(name, alt) },
    });
    const parsed = room.safeParse(retainedRoom("\u2800", "\u115F"));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const looks = (
        parsed.data.config as {
          meme_looks?: { looks: { name: string; sample: { alt: string } | null }[] };
        }
      ).meme_looks?.looks;
      expect(looks?.[0].name).toBe("Untitled look");
      expect(looks?.[0].sample?.alt).toBe("Untitled look");
    }
    expect(
      memeLookCatalogue.safeParse(retainedLooks("\u2800", "\u115F")).success,
    ).toBe(false);
    // The same hole the affiliate guard had (#1157): a label of only
    // U+2800 + U+0085 (NEXT LINE, which trim() does not strip) must also
    // normalize on read, not survive as a blank label.
    const nelParsed = room.safeParse(retainedRoom("\u2800\u0085", "\u0085"));
    expect(nelParsed.success).toBe(true);
    if (nelParsed.success) {
      const looks = (
        nelParsed.data.config as {
          meme_looks?: { looks: { name: string; sample: { alt: string } | null }[] };
        }
      ).meme_looks?.looks;
      expect(looks?.[0].name).toBe("Untitled look");
      expect(looks?.[0].sample?.alt).toBe("Untitled look");
    }
    expect(
      memeLookCatalogue.safeParse(retainedLooks("\u2800\u0085", "\u0085")).success,
    ).toBe(false);
  });
});
