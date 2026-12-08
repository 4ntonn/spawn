import { describe, expect, it } from "vitest";
import {
  creatorDefinition,
  creatorDraft,
  creatorSaveCommand,
} from "../../src/api/creatorPipelineSchemas";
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
function makeSaveCommand(prompt: string) {
  return {
    pipeline_id: null,
    expected_revision: 0,
    expected_room_revision: 1,
    definition: makeDefinition(prompt),
  };
}
describe("creator save admission: non-blank generate_video prompt", () => {
  it("rejects an empty or whitespace-only prompt on save", () => {
    for (const blank of ["", "   "]) {
      const parsed = creatorSaveCommand.safeParse(makeSaveCommand(blank));
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual([
          "definition",
          "nodes",
          0,
          "prompt",
        ]);
      }
    }
  });
  it("accepts a normal prompt on save", () => {
    expect(
      creatorSaveCommand.safeParse(
        makeSaveCommand("A cat in a garden"),
      ).success,
    ).toBe(true);
  });
  it("keeps retained definitions readable: padded prompt parses byte-identical", () => {
    const parsed = creatorDefinition.safeParse(
      makeDefinition("  A cat in a garden  "),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(
        (parsed.data.nodes[0] as { prompt: string }).prompt,
      ).toBe("  A cat in a garden  ");
    }
  });
  it("keeps retained definitions readable: stored empty prompt still decodes", () => {
    expect(creatorDefinition.safeParse(makeDefinition("")).success).toBe(true);
    const draft = creatorDraft.safeParse({
      pipeline_id: "pipe-1",
      room_id: "room-1",
      revision: 1,
      definition_hash: `sha256:${"0".repeat(64)}`,
      definition: makeDefinition(""),
      created_at: "2026-12-08T00:00:00.000Z",
      updated_at: "2026-12-08T00:00:00.000Z",
    });
    expect(draft.success).toBe(true);
  });
});
