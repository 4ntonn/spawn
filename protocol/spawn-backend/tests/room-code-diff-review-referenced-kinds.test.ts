import { describe, expect, it } from "vitest";
import { room } from "../../src/api/roomSchemas";

const now = "2026-11-20T00:00:00Z";

function artifact(artifact_id: string, kind: string, content: unknown) {
  return {
    artifact_id,
    room_id: "room-1",
    revision: 1,
    kind,
    title: artifact_id,
    content,
    status: "proposed",
    content_hash: "hash",
    provenance: {
      source: "workflow_derived",
      task_id: null,
      run_id: null,
      workflow_id: null,
      agent_id: null,
      agent_version: null,
      context_ids: [],
      input_artifact_ids: [],
      execution_mode: "none",
    },
    created_at: now,
    updated_at: now,
  };
}

function bundle(diff_artifact_id: string, review_artifact_id: string) {
  return artifact("art-bundle", "code_diff_review", {
    type: "code_diff_review",
    diff_artifact_id,
    review_artifact_id,
    verdict: "approve",
  });
}

function codingRoom(artifacts: unknown[]) {
  return {
    room_id: "room-1",
    project_id: "project-1",
    revision: 1,
    kind: "coding",
    name: "Room",
    description: "A room.",
    visibility: "private",
    brief: "A brief.",
    config: { kind: "coding", language: null, repository_label: null },
    roles: [],
    context: [],
    linked_tasks: [],
    artifacts,
    capabilities: [],
    session: null,
    created_at: now,
    updated_at: now,
  };
}

describe("code_diff_review referenced artifact kinds", () => {
  it("rejects a bundle naming same-room artifacts of the wrong kind", () => {
    const result = room.safeParse(
      codingRoom([
        artifact("art-img", "image", {
          type: "media",
        url: "https://example.com/art-img.png",
        mime_type: "image/png",
          caption: "Image.",
        }),
        artifact("art-txt", "text", { type: "text", text: "Text." }),
        bundle("art-img", "art-txt"),
      ]),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual([
        "artifacts",
        2,
        "content",
        "diff_artifact_id",
      ]);
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual([
        "artifacts",
        2,
        "content",
        "review_artifact_id",
      ]);
    }
  });

  it("accepts a bundle naming a real code_diff and code_review", () => {
    const result = room.safeParse(
      codingRoom([
        artifact("art-diff", "code_diff", {
          type: "code_diff",
          summary: "Diff.",
          diff: "diff --git a/a b/a",
        }),
        artifact("art-review", "code_review", {
          type: "code_review",
          summary: "Review.",
          verdict: "approve",
          findings: [],
        }),
        bundle("art-diff", "art-review"),
      ]),
    );
    expect(result.success).toBe(true);
  });

  it("accepts a bundle naming absent artifacts", () => {
    const result = room.safeParse(
      codingRoom([bundle("art-diff", "art-review")]),
    );
    expect(result.success).toBe(true);
  });
});
