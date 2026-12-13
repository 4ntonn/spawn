import { describe, expect, it } from "vitest";
import { creatorPlanCommand } from "../../src/api/creatorPipelineSchemas";

describe("creatorPlanCommand prompt visible text", () => {
  it("accepts a visible prompt", () => {
    expect(creatorPlanCommand.safeParse({ expected_revision: 1, prompt: "Make a teaser" }).success).toBe(true);
  });
  it("rejects a prompt of only control or format characters", () => {
    for (const prompt of ["\u0007", "\uFFF9", "\u{13430}"]) {
      const result = creatorPlanCommand.safeParse({ expected_revision: 1, prompt });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0]?.path).toEqual(["prompt"]);
    }
  });
});
