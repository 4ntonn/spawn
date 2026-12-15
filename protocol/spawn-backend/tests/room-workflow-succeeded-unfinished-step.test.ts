import { describe, expect, it } from "vitest";
import { workflow } from "../../src/api/roomSchemas";

const role = {
  role_id: "role-1",
  role: "researcher" as const,
  agent_id: "agent-1",
  agent_version: 1,
  assigned_at: "2026-12-15T00:00:00Z",
};

const step = (state: string) => ({
  step_id: "step-1",
  role_id: "role-1",
  stage: "research" as const,
  state,
  task_id: null,
  run_id: null,
  artifact_ids: [],
  budget_cap_micro_usd: "100",
  error_code: state === "failed" ? "provider_timeout" : null,
});

const makeWorkflow = (state: string, stepState: string) => ({
  workflow_id: "wf-1",
  room_id: "room-1",
  revision: 1,
  kind: "research_findings" as const,
  state,
  brief: "A brief.",
  context_snapshot: [],
  role_snapshot: [role],
  steps: [step(stepState)],
  artifact_ids: [],
  execution: null,
  reason: null,
  created_at: "2026-12-15T00:00:00Z",
  updated_at: "2026-12-15T00:00:00Z",
});

describe("succeeded workflow steps are finished", () => {
  it("rejects a succeeded workflow with an unfinished step", () => {
    for (const stepState of ["pending", "queued", "blocked"] as const) {
      const parsed = workflow.safeParse(makeWorkflow("succeeded", stepState));
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["steps", 0, "state"],
              message:
                "succeeded workflow steps must not still be pending, queued or blocked",
            }),
          ]),
        );
      }
    }
  });

  it("accepts a succeeded workflow whose step succeeded", () => {
    expect(workflow.safeParse(makeWorkflow("succeeded", "succeeded")).success).toBe(true);
  });

  it("keeps never-started steps valid on failed and cancelled workflows", () => {
    expect(workflow.safeParse(makeWorkflow("failed", "pending")).success).toBe(true);
    expect(workflow.safeParse(makeWorkflow("cancelled", "queued")).success).toBe(true);
  });
});
