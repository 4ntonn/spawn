import { describe, expect, it } from "vitest";
import { artifact } from "../../src/api/roomSchemas";

function makeArtifact(overrides: Record<string, unknown> = {}) {
  return {
    artifact_id: "art-1",
    room_id: "room-1",
    kind: "code_diff_review",
    title: "Review",
    content: {
      type: "code_diff_review",
      diff_artifact_id: "art-2",
      review_artifact_id: "art-3",
      verdict: "approve",
    },
    status: "proposed",
    revision: 1,
    content_hash: "hash",
    provenance: {
      source: "workflow_derived",
      task_id: null,
      run_id: null,
      workflow_id: null,
      agent_id: null,
      agent_version: null,
      context_ids: [],
      input_artifact_ids: ["art-2"],
      execution_mode: "none",
    },
    created_at: "2026-12-12T00:00:00Z",
    updated_at: "2026-12-12T00:00:00Z",
    ...overrides,
  };
}

describe("roomSchemas artifact self-reference", () => {
  it("accepts an artifact referencing other artifacts", () => {
    expect(artifact.safeParse(makeArtifact()).success).toBe(true);
  });

  it("rejects an artifact listing itself as an input", () => {
    const parsed = artifact.safeParse(
      makeArtifact({
        provenance: {
          ...makeArtifact().provenance,
          input_artifact_ids: ["art-2", "art-1"],
        },
      }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["provenance", "input_artifact_ids", 1],
          }),
        ]),
      );
    }
  });

  it("rejects a code_diff_review naming itself as the diff or the review", () => {
    for (const content of [
      {
        type: "code_diff_review",
        diff_artifact_id: "art-1",
        review_artifact_id: "art-3",
        verdict: "approve",
      },
      {
        type: "code_diff_review",
        diff_artifact_id: "art-2",
        review_artifact_id: "art-1",
        verdict: "approve",
      },
    ]) {
      expect(artifact.safeParse(makeArtifact({ content })).success).toBe(false);
    }
  });
});
