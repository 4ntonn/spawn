import { describe, expect, it } from "vitest";
import { creatorDefinition } from "../../src/api/creatorPipelineSchemas";

function definition(node: Record<string, unknown>) {
  return {
    version: 1 as const,
    name: "Creator flow",
    preset_id: null,
    sources: [],
    nodes: [
      {
        node_id: "gen_1",
        kind: "generate_video" as const,
        prompt: "A scenic sunrise",
        recipe_id: null,
        role_id: null,
        reference_artifact_id: null,
        ...node,
      },
    ],
  };
}

describe("creator definition input_mode", () => {
  it("must agree with the reference artifact on every definition read", () => {
    expect(
      creatorDefinition.safeParse(definition({ input_mode: "first_frame" })).success,
    ).toBe(false);
    expect(
      creatorDefinition.safeParse(
        definition({ input_mode: "text", reference_artifact_id: "artifact_1" }),
      ).success,
    ).toBe(false);
    expect(creatorDefinition.safeParse(definition({ input_mode: "text" })).success).toBe(true);
    expect(
      creatorDefinition.safeParse(
        definition({ input_mode: "first_frame", reference_artifact_id: "artifact_1" }),
      ).success,
    ).toBe(true);
    expect(creatorDefinition.safeParse(definition({})).success).toBe(true);
  });
});
