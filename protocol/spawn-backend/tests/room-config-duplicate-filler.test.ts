import { describe, expect, it } from "vitest";
import { config } from "../../src/api/roomSchemas";

// duplicateTextKey in roomSchemas mirrors backrooms/check.mjs, whose
// keyInput strips non-content fillers (zero-width space, word joiner,
// soft hyphen, Hangul/Braille blank fillers, annotation anchors) before
// keying. The room-schema copy only trimmed, so a question or shot id
// respelled with an invisible filler rendered as the plain entry while
// keying differently, letting the same entry in twice.
describe("room config duplicate keys strip invisible fillers", () => {
  it("rejects a filler respelling of a research question", () => {
    for (const questions of [
      ["What is X?", "What\u200b is X?"],
      ["What is X?", "What is X?\u00ad"],
      ["What is X?", "What is X?\u3164"],
      ["What is X?", "\u2800What is X?"],
      // Default_Ignorable respellings beyond the old hand list.
      ["What is X?", "What is X?\u2063"],
      ["What is X?", "What is X?\u{e0061}"],
      ["What is X?", "What is X?\u17b4"],
      ["What is X?", "What is X?\u180b"],
      ["What is X?", "What is X?\u{e0100}"],
      ["What is X?", "What is X?\u061c"],
      ["What is X?", "What is X?\u200e"],
      ["What is X?", "What is X?\u206a"],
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

  it("rejects a filler respelling of a shot_id", () => {
    const shot = (shot_id: string) => ({
      shot_id,
      description: "Shot.",
      duration_seconds: null,
    });
    for (const shots of [
      [shot("intro 1"), shot("intro 1\u3164")],
      [shot("intro 1"), shot("intro\u2060 1")],
      [shot("intro 1"), shot("\u200bintro 1")],
      [shot("intro 1"), shot("intro 1\u2063")],
      [shot("intro 1"), shot("intro 1\u{e0061}")],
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

  it("keeps joiner-distinct entries distinct", () => {
    // ZWNJ/ZWJ shape the rendered words (Persian/Arabic shaping, emoji
    // sequences), so they are not fillers: entries differing only by a
    // joiner stay distinct, as in backrooms/check.mjs keyInput.
    expect(
      config.safeParse({
        kind: "research",
        questions: ["What is X?", "What\u200c is X?"],
        citation_policy: "provided_sources_only",
      }).success,
    ).toBe(true);
    const shot = (shot_id: string) => ({
      shot_id,
      description: "Shot.",
      duration_seconds: null,
    });
    expect(
      config.safeParse({
        kind: "video",
        storyboard: "Board.",
        shots: [shot("intro 1"), shot("intro\u200d 1")],
      }).success,
    ).toBe(true);
  });
});
