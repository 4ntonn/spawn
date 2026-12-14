import { describe, expect, it } from "vitest";
import { artifact } from "../../src/api/roomSchemas";

function makeArtifact(provenance: Record<string, unknown>) {
  return {
    artifact_id: "art-1",
    room_id: "room-1",
    kind: "text",
    title: "Notes",
    content: { type: "text", text: "hello" },
    status: "proposed",
    revision: 1,
    content_hash: "hash",
    provenance: {
      source: "model_generated",
      task_id: null,
      run_id: null,
      workflow_id: null,
      agent_id: null,
      agent_version: null,
      context_ids: [],
      input_artifact_ids: [],
      execution_mode: "live",
      ...provenance,
    },
    created_at: "2026-12-14T00:00:00Z",
    updated_at: "2026-12-14T00:00:00Z",
  };
}

describe("roomSchemas artifact provenance run identity", () => {
  it("accepts a paired task and run, and neither", () => {
    expect(artifact.safeParse(makeArtifact({})).success).toBe(true);
    expect(
      artifact.safeParse(makeArtifact({ task_id: "task-1", run_id: "run-1" }))
        .success,
    ).toBe(true);
    expect(
      artifact.safeParse(makeArtifact({ task_id: "task-1" })).success,
    ).toBe(true);
  });

  it("refuses a provenance run naming no task", () => {
    const parsed = artifact.safeParse(makeArtifact({ run_id: "run-1" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["provenance", "run_id"] }),
        ]),
      );
    }
    // An empty or whitespace-only task_id names no task either.
    expect(
      artifact.safeParse(makeArtifact({ task_id: "", run_id: "run-1" }))
        .success,
    ).toBe(false);
    expect(
      artifact.safeParse(makeArtifact({ task_id: "   ", run_id: "run-1" }))
        .success,
    ).toBe(false);
    // Blank-rendering-only spellings name no task (or no run) either:
    // trim() alone leaves zero-width and braille-blank ids standing.
    for (const blank of ["\u200b", "\u2800", " \u200b "]) {
      expect(
        artifact.safeParse(makeArtifact({ task_id: blank, run_id: "run-1" }))
          .success,
      ).toBe(false);
      expect(
        artifact.safeParse(makeArtifact({ task_id: "task-1", run_id: blank }))
          .success,
      ).toBe(false);
    }
  });
});
