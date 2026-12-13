import { describe, expect, it } from "vitest";
import { config } from "../../src/api/roomSchemas";

// A compatibility respelling (fullwidth letters, a circled digit, a
// vulgar fraction, a keycap) renders as the plain entry, like the
// room-name, workflow-tag and look-name keys, so it is the same
// question or shot id for the duplicate rules; case stays distinct.
describe("room config duplicate keys fold compatibility spellings", () => {
  it("rejects a fullwidth respelling of a research question", () => {
    const result = config.safeParse({
      kind: "research",
      questions: ["What is X?", "Ｗｈａｔ ｉｓ Ｘ?"],
      citation_policy: "provided_sources_only",
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.map((issue) => issue.message)).toContain(
        "Duplicate question in questions",
      );
  });

  it("rejects an edge-padded respelling of a research question", () => {
    for (const questions of [
      ["What is X?", "　What is X?"],
      ["What is X?", "　Ｗｈａｔ ｉｓ Ｘ?"],
    ]) {
      const result = config.safeParse({
        kind: "research",
        questions,
        citation_policy: "provided_sources_only",
      });
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error.issues.map((issue) => issue.message)).toContain(
          "Duplicate question in questions",
        );
    }
  });

  it("rejects circled, fraction and keycap respellings of a shot_id", () => {
    const shot = (shot_id: string) => ({
      shot_id,
      description: "Shot.",
      duration_seconds: null,
    });
    for (const shots of [
      [shot("intro 1"), shot("ｉｎｔｒｏ ①")],
      [shot("part 1/2"), shot("part ½")],
      [shot("part 1"), shot("part 1️⃣")],
    ]) {
      const result = config.safeParse({
        kind: "video",
        storyboard: "Board.",
        shots,
      });
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error.issues.map((issue) => issue.message)).toContain(
          "Duplicate shot_id in shots",
        );
    }
  });

  it("keeps case-distinct entries distinct", () => {
    expect(
      config.safeParse({
        kind: "research",
        questions: ["What is X?", "what is x?"],
        citation_policy: "provided_sources_only",
      }).success,
    ).toBe(true);
  });
});
