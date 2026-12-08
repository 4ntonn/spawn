import { describe, expect, it } from "vitest";
import { creatorDefinition } from "../../src/api/creatorPipelineSchemas";

function makeDefinition(prompt: string) {
  return {
    version: 1 as const,
    name: "Test pipeline",
    preset_id: null,
    sources: [],
    nodes: [
      {
        node_id: "gen1",
        kind: "generate_video" as const,
        prompt,
        recipe_id: null,
        role_id: null,
        reference_artifact_id: null,
      },
    ],
  };
}

describe("creatorGenerationNode.prompt", () => {
  it("accepts a normal prompt", () => {
    expect(creatorDefinition.safeParse(makeDefinition("A cat in a garden")).success).toBe(true);
  });

  it("rejects an empty or whitespace-only prompt", () => {
    for (const blank of ["", "   "]) {
      const parsed = creatorDefinition.safeParse(makeDefinition(blank));
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["nodes", 0, "prompt"]);
      }
    }
  });

  it("trims a padded prompt", () => {
    const parsed = creatorDefinition.safeParse(makeDefinition("  A cat in a garden  "));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect((parsed.data.nodes[0] as { prompt: string }).prompt).toBe("A cat in a garden");
    }
  });
});
