import { describe, expect, it } from "vitest";
import { creatorDefinition } from "../../src/api/creatorPipelineSchemas";

const definition = (prompt: string) => ({
  version: 1 as const,
  name: "Creator flow",
  preset_id: null,
  sources: [],
  nodes: [
    {
      node_id: "gen_1",
      kind: "generate_video" as const,
      prompt,
      recipe_id: null,
      role_id: null,
      reference_artifact_id: null,
    },
  ],
});

describe("creatorDefinition generation prompt", () => {
  it("accepts a visible generation prompt", () => {
    expect(creatorDefinition.safeParse(definition("A scenic sunrise")).success).toBe(true);
  });

  it("rejects a blank or blank-rendering generation prompt", () => {
    for (const prompt of ["", "   ", "\u200b", "\u2800", "\u0000\u0007", "\uFFF9", "\u{13430}"]) {
      expect(creatorDefinition.safeParse(definition(prompt)).success).toBe(false);
    }
  });
});
