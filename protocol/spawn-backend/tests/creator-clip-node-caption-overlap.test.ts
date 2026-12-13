import { describe, expect, it } from "vitest";
import { creatorClipNode } from "../../src/api/creatorPipelineSchemas";

function makeClipNode(
  captions: Array<{ from_ms: number; to_ms: number; text: string }>,
) {
  return {
    node_id: "clip-1",
    kind: "render_clip" as const,
    source: { kind: "local" as const, source_id: "src-1" },
    in_ms: 0,
    out_ms: 5000,
    aspect: "9:16" as const,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    captions,
    audio: "source" as const,
  };
}

describe("creatorClipNode caption overlap", () => {
  it("accepts adjacent and out-of-order non-overlapping captions", () => {
    expect(
      creatorClipNode.safeParse(
        makeClipNode([
          { from_ms: 0, to_ms: 1000, text: "First" },
          { from_ms: 1000, to_ms: 2000, text: "Second" },
        ]),
      ).success,
    ).toBe(true);
    expect(
      creatorClipNode.safeParse(
        makeClipNode([
          { from_ms: 2000, to_ms: 3000, text: "Later" },
          { from_ms: 0, to_ms: 1000, text: "Earlier" },
        ]),
      ).success,
    ).toBe(true);
  });

  it("rejects captions covering the same moment", () => {
    const parsed = creatorClipNode.safeParse(
      makeClipNode([
        { from_ms: 0, to_ms: 2000, text: "First" },
        { from_ms: 1000, to_ms: 3000, text: "Overlapping" },
      ]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["captions", 1, "from_ms"],
            message: "Captions must not overlap",
          }),
        ]),
      );
    }
  });
});
