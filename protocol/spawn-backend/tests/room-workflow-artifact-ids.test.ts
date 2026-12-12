import { describe, expect, it } from "vitest";
import { workflow } from "../../src/api/roomSchemas";

function makeWorkflow(stepArtifactIds: string[], artifactIds: string[]) {
  return {
    workflow_id: "wf-1",
    room_id: "room-1",
    revision: 1,
    kind: "coding_review" as const,
    state: "draft" as const,
    brief: "Review the patch",
    context_snapshot: [],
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
        artifact_ids: stepArtifactIds,
        budget_cap_micro_usd: "1000",
        error_code: null,
      },
    ],
    artifact_ids: artifactIds,
    execution: null,
    reason: null,
    created_at: "2026-12-07T00:00:00.000Z",
    updated_at: "2026-12-07T00:00:00.000Z",
  };
}

describe("roomSchemas workflow artifact_ids uniqueness", () => {
  it("accepts distinct artifact_ids at workflow and step level", () => {
    expect(
      workflow.safeParse(makeWorkflow(["art-1", "art-2"], ["art-1", "art-2"]))
        .success,
    ).toBe(true);
  });

  it("rejects a repeated artifact_id in workflow.artifact_ids", () => {
    const parsed = workflow.safeParse(makeWorkflow([], ["art-1", "art-1"]));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["artifact_ids", 1],
            message: "Duplicate artifact_id in artifact_ids",
          }),
        ]),
      );
    }
  });

  it("rejects a repeated artifact_id in a step's artifact_ids", () => {
    const parsed = workflow.safeParse(makeWorkflow(["art-1", "art-1"], []));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["steps", 0, "artifact_ids", 1],
            message: "Duplicate artifact_id in artifact_ids",
          }),
        ]),
      );
    }
  });
});
