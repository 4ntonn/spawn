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
    created_at: "2026-12-12T00:00:00Z",
    updated_at: "2026-12-12T00:00:00Z",
  };
}

describe("roomSchemas artifact provenance identifiers", () => {
  it("rejects blank provenance identifiers", () => {
    for (const field of ["task_id", "run_id", "workflow_id", "agent_id"]) {
      expect(
        artifact.safeParse(makeArtifact({ [field]: "" })).success,
        field,
      ).toBe(false);
    }
  });

  it("accepts paired task/run ids and all-null provenance", () => {
    // Generated media artifacts legitimately carry a run_id and no
    // task_id: a media run is not started from a task.
    expect(
      artifact.safeParse({
        ...makeArtifact({ task_id: null, run_id: "run-1" }),
        kind: "image",
        content: {
          type: "media",
          url: "https://example.invalid/art.png",
          mime_type: "image/png",
          caption: "",
        },
      }).success,
    ).toBe(true);
    expect(
      artifact.safeParse(makeArtifact({ task_id: "task-1", run_id: "run-1" }))
        .success,
    ).toBe(true);
    expect(
      artifact.safeParse(makeArtifact({ task_id: "task-1" })).success,
    ).toBe(true);
    expect(artifact.safeParse(makeArtifact({})).success).toBe(true);
  });
});
