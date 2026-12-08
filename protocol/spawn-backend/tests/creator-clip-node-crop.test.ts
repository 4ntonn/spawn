import { describe, expect, it } from "vitest";
import { creatorClipNode } from "../../src/api/creatorPipelineSchemas";

function makeClipNode(crop: { x: number; y: number; width: number; height: number }) {
  return {
    node_id: "clip-1",
    kind: "render_clip" as const,
    source: { kind: "local" as const, source_id: "src-1" },
    in_ms: 0,
    out_ms: 5000,
    aspect: "9:16" as const,
    crop,
    captions: [],
    audio: "source" as const,
  };
}

describe("creatorClipNode.crop bounds", () => {
  it("accepts crop within normalized [0, 1] source bounds", () => {
    expect(
      creatorClipNode.safeParse(
        makeClipNode({ x: 0.25, y: 0.1, width: 0.75, height: 0.9 }),
      ).success,
    ).toBe(true);
  });

  it("rejects crop exceeding horizontal or vertical source bounds", () => {
    const horizontal = creatorClipNode.safeParse(
      makeClipNode({ x: 0.6, y: 0, width: 0.5, height: 1 }),
    );
    expect(horizontal.success).toBe(false);
    if (!horizontal.success) {
      expect(horizontal.error.issues[0]?.path).toEqual(["crop"]);
    }

    const vertical = creatorClipNode.safeParse(
      makeClipNode({ x: 0, y: 0.7, width: 1, height: 0.4 }),
    );
    expect(vertical.success).toBe(false);
    if (!vertical.success) {
      expect(vertical.error.issues[0]?.path).toEqual(["crop"]);
    }
  });
});
