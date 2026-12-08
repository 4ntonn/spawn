import { describe, expect, it } from "vitest";
import { CREATOR_LIMITS, creatorClipNode } from "../../src/api/creatorPipelineSchemas";

function makeClipNode(in_ms: number, out_ms: number) {
  return {
    node_id: "clip-1",
    kind: "render_clip" as const,
    source: { kind: "local" as const, source_id: "src-1" },
    in_ms,
    out_ms,
    aspect: "9:16" as const,
    crop: { x: 0, y: 0, width: 1, height: 1 },
    captions: [],
    audio: "source" as const,
  };
}

describe("creatorClipNode duration bounds", () => {
  it("accepts clips with duration within (0, clipDurationMs]", () => {
    expect(creatorClipNode.safeParse(makeClipNode(0, 5000)).success).toBe(true);
    expect(
      creatorClipNode.safeParse(
        makeClipNode(1000, 1000 + CREATOR_LIMITS.clipDurationMs),
      ).success,
    ).toBe(true);
  });

  it("rejects clips where out_ms <= in_ms or duration exceeds clipDurationMs", () => {
    const inverted = creatorClipNode.safeParse(makeClipNode(5000, 5000));
    expect(inverted.success).toBe(false);
    if (!inverted.success) {
      expect(inverted.error.issues[0]?.path).toEqual(["out_ms"]);
    }

    const tooLong = creatorClipNode.safeParse(
      makeClipNode(0, CREATOR_LIMITS.clipDurationMs + 1),
    );
    expect(tooLong.success).toBe(false);
    if (!tooLong.success) {
      expect(tooLong.error.issues[0]?.path).toEqual(["out_ms"]);
    }
  });
});
