import { describe, expect, it } from "vitest";
import { creatorLocalSource } from "../../src/api/creatorPipelineSchemas";

const blanks = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function makeSource(name: string) {
  return {
    source_id: "source-1",
    name,
    fingerprint: null,
    bytes: null,
    duration_ms: null,
    mime_type: null,
  };
}

describe("blank-rendering creator local source name", () => {
  it("accepts a visible name, including blank-rendering padding", () => {
    expect(creatorLocalSource.safeParse(makeSource("Opening clip.mp4")).success).toBe(true);
    expect(creatorLocalSource.safeParse(makeSource("\u200bOpening clip.mp4\u2800")).success).toBe(true);
  });

  it("rejects a name that renders as nothing at its own path", () => {
    for (const bad of blanks) {
      const parsed = creatorLocalSource.safeParse(makeSource(bad));
      expect(parsed.success, JSON.stringify(bad)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["name"],
              message: "creatorLocalSource.name must contain visible text",
            }),
          ]),
        );
      }
    }
  });
});
