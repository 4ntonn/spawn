import { describe, expect, it } from "vitest";
import { CREATOR_LIMITS } from "../../src/api/creatorPipelineSchemas";

describe("creator limits", () => {
  it("cannot be raised through the export", () => {
    expect(Object.isFrozen(CREATOR_LIMITS)).toBe(true);
    expect(() => {
      (CREATOR_LIMITS as { nodes: number }).nodes = 10_000;
    }).toThrow(TypeError);
    expect(() => {
      (CREATOR_LIMITS as { clipDurationMs: number }).clipDurationMs =
        Number.MAX_SAFE_INTEGER;
    }).toThrow(TypeError);
    expect(CREATOR_LIMITS.nodes).toBe(8);
    expect(CREATOR_LIMITS.clipDurationMs).toBe(60_000);
  });
});
