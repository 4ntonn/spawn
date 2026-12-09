import { describe, expect, it } from "vitest";
import { workflow } from "../../src/api/roomSchemas";

function makeContext(contextId: string) {
  return {
    context_id: contextId,
    kind: "note" as const,
    title: "Spec",
    text: "Details",
    path: null,
    url: null,
    content_hash: "sha256:abc",
    provenance: "owner_provided_unverified" as const,
    created_at: "2026-12-07T00:00:00.000Z",
  };
}

function makeWorkflow(contextSnapshot: ReturnType<typeof makeContext>[]) {
  return {
    workflow_id: "wf-1",
    room_id: "room-1",
    revision: 1,
    kind: "coding_review" as const,
    state: "draft" as const,
    brief: "Review the patch",
    context_snapshot: contextSnapshot,
    role_snapshot: [
      {
        role_id: "role-1",
        role: "reviewer" as const,
        agent_id: "agent-1",
        agent_version: 1,
        assigned_at: "2026-12-07T00:00:00.000Z",
      },
    ],
    steps: [
      {
        step_id: "step-1",
        role_id: "role-1",
        stage: "review" as const,
        state: "pending" as const,
        task_id: null,
        run_id: null,
        artifact_ids: [],
        budget_cap_micro_usd: "1000",
        error_code: null,
      },
    ],
    artifact_ids: [],
    execution: null,
    reason: null,
    created_at: "2026-12-07T00:00:00.000Z",
    updated_at: "2026-12-07T00:00:00.000Z",
  };
}

describe("roomSchemas workflow.context_snapshot uniqueness", () => {
  it("accepts distinct context_ids in context_snapshot", () => {
    const parsed = workflow.safeParse(
      makeWorkflow([makeContext("ctx-1"), makeContext("ctx-2")]),
    );
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate context_ids in context_snapshot", () => {
    const parsed = workflow.safeParse(
      makeWorkflow([makeContext("ctx-1"), makeContext("ctx-1")]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["context_snapshot", 1, "context_id"],
            message: "Duplicate context_id in context_snapshot",
          }),
        ]),
      );
    }
  });
});
