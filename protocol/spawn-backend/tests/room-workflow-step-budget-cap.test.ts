import { describe, expect, it } from "vitest";
import { workflow } from "../../src/api/roomSchemas";

function makeWorkflow(
  budgetCap: string,
  execution: { mode: "live"; max_budget_micro_usd: string; allow_model_calls: true } | null,
) {
  return {
    workflow_id: "wf-1",
    room_id: "room-1",
    revision: 1,
    kind: "research_findings" as const,
    state: "running" as const,
    brief: "A brief.",
    context_snapshot: [],
    role_snapshot: [
      {
        role_id: "role-1",
        role: "researcher" as const,
        agent_id: "agent-1",
        agent_version: 1,
        assigned_at: "2026-12-13T00:00:00Z",
      },
    ],
    steps: [
      {
        step_id: "step-1",
        role_id: "role-1",
        stage: "research" as const,
        state: "running" as const,
        task_id: null,
        run_id: null,
        artifact_ids: [],
        budget_cap_micro_usd: budgetCap,
        error_code: null,
      },
    ],
    artifact_ids: [],
    execution,
    reason: null,
    created_at: "2026-12-13T00:00:00Z",
    updated_at: "2026-12-13T00:00:00Z",
  };
}

const consent = (max: string) => ({
  mode: "live" as const,
  max_budget_micro_usd: max,
  allow_model_calls: true as const,
});

describe("roomSchemas workflow step budget cap within execution consent", () => {
  it("rejects a step cap above the consented execution maximum", () => {
    const parsed = workflow.safeParse(makeWorkflow("2500", consent("1000")));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["steps", 0, "budget_cap_micro_usd"],
            message:
              "workflow step budget_cap_micro_usd must not exceed execution.max_budget_micro_usd",
          }),
        ]),
      );
    }
  });

  it("accepts a step cap at or below the maximum, and any cap without consent yet", () => {
    expect(workflow.safeParse(makeWorkflow("1000", consent("1000"))).success).toBe(true);
    expect(workflow.safeParse(makeWorkflow("999", consent("1000"))).success).toBe(true);
    // A draft has no execution consent yet, so its planned step cap is
    // not bounded by a maximum that does not exist.
    expect(workflow.safeParse(makeWorkflow("2500", null)).success).toBe(true);
  });

  it("compares long amounts exactly instead of through Number", () => {
    const max = "9007199254740993"; // 2^53 + 1, not representable as a double
    expect(workflow.safeParse(makeWorkflow(max, consent(max))).success).toBe(true);
    expect(
      workflow.safeParse(makeWorkflow("9007199254740994", consent(max))).success,
    ).toBe(false);
  });
});
