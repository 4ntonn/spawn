import { describe, expect, it } from "vitest";
import { creatorClipNode } from "../../src/api/creatorPipelineSchemas";

function makeClipNode(captions: Array<{ from_ms: number; to_ms: number; text: string }>) {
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

describe("creatorClipNode.captions time range", () => {
  it("accepts captions where to_ms exceeds from_ms", () => {
    expect(
      creatorClipNode.safeParse(
        makeClipNode([{ from_ms: 500, to_ms: 1500, text: "Hello" }]),
      ).success,
    ).toBe(true);
  });

  it("rejects captions where to_ms is less than or equal to from_ms", () => {
    const equal = creatorClipNode.safeParse(
      makeClipNode([{ from_ms: 1000, to_ms: 1000, text: "Zero width" }]),
    );
    expect(equal.success).toBe(false);
    if (!equal.success) {
      expect(equal.error.issues[0]?.path).toEqual(["captions", 0, "to_ms"]);
    }

    const inverted = creatorClipNode.safeParse(
      makeClipNode([{ from_ms: 2000, to_ms: 1000, text: "Inverted" }]),
    );
    expect(inverted.success).toBe(false);
    if (!inverted.success) {
      expect(inverted.error.issues[0]?.path).toEqual(["captions", 0, "to_ms"]);
    }
  });

  it("accepts a caption ending exactly at the clip duration", () => {
    expect(
      creatorClipNode.safeParse(
        makeClipNode([{ from_ms: 0, to_ms: 5000, text: "Full clip" }]),
      ).success,
    ).toBe(true);
  });

  it("rejects a caption whose to_ms exceeds the clip duration", () => {
    const pastEnd = creatorClipNode.safeParse(
      makeClipNode([{ from_ms: 0, to_ms: 6000, text: "Too long" }]),
    );
    expect(pastEnd.success).toBe(false);
    if (!pastEnd.success) {
      expect(pastEnd.error.issues[0]?.path).toEqual(["captions"]);
    }
  });
});

