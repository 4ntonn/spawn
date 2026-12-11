import { describe, expect, it } from "vitest";
import {
  creatorDefinition,
  creatorSaveCommand,
} from "../../src/api/creatorPipelineSchemas";

const validDefinition = {
  version: 1 as const,
  name: "Starter pipeline",
  preset_id: null,
  sources: [],
  nodes: [
    {
      node_id: "gen-1",
      kind: "generate_video" as const,
      prompt: "A calm sunset over the ocean",
      recipe_id: null,
      role_id: null,
      reference_artifact_id: null,
    },
  ],
};

describe("creatorSaveCommand revision consistency", () => {
  it("accepts expected_revision 0 for new pipelines and >= 1 for existing pipelines", () => {
    expect(
      creatorSaveCommand.safeParse({
        pipeline_id: null,
        expected_revision: 0,
        expected_room_revision: 1,
        definition: validDefinition,
      }).success,
    ).toBe(true);

    expect(
      creatorSaveCommand.safeParse({
        pipeline_id: "pipe-1",
        expected_revision: 1,
        expected_room_revision: 2,
        definition: validDefinition,
      }).success,
    ).toBe(true);
  });

  it("rejects mismatched pipeline_id and expected_revision", () => {
    const newWithNonZero = creatorSaveCommand.safeParse({
      pipeline_id: null,
      expected_revision: 1,
      expected_room_revision: 1,
      definition: validDefinition,
    });
    expect(newWithNonZero.success).toBe(false);
    if (!newWithNonZero.success) {
      expect(newWithNonZero.error.issues[0]?.path).toEqual(["expected_revision"]);
    }

    const existingWithZero = creatorSaveCommand.safeParse({
      pipeline_id: "pipe-1",
      expected_revision: 0,
      expected_room_revision: 1,
      definition: validDefinition,
    });
    expect(existingWithZero.success).toBe(false);
    if (!existingWithZero.success) {
      expect(existingWithZero.error.issues[0]?.path).toEqual(["expected_revision"]);
    }
  });
  it("rejects an input_mode that contradicts the reference artifact", () => {
    const generate = validDefinition.nodes[0];
    const saveWith = (node: Record<string, unknown>) =>
      creatorSaveCommand.safeParse({
        pipeline_id: null,
        expected_revision: 0,
        expected_room_revision: 1,
        definition: { ...validDefinition, nodes: [node] },
      });
    for (const node of [
      { ...generate, input_mode: "first_frame", reference_artifact_id: null },
      { ...generate, input_mode: "text", reference_artifact_id: "art-1" },
    ]) {
      const result = saveWith(node);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((issue) => issue.path)).toContainEqual(
          ["definition", "nodes", 0, "input_mode"],
        );
      }
      expect(
        creatorDefinition.safeParse({ ...validDefinition, nodes: [node] })
          .success,
      ).toBe(true);
    }
    for (const node of [
      { ...generate, input_mode: "text", reference_artifact_id: null },
      {
        ...generate,
        input_mode: "first_frame",
        reference_artifact_id: "art-1",
      },
      { ...generate, reference_artifact_id: "art-1" },
    ]) {
      expect(saveWith(node).success).toBe(true);
    }
  });
});
