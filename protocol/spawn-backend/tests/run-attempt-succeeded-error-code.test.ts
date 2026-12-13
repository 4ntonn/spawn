import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

const baseRun = {
  run_id: "run_1",
  revision: 1,
  workflow_id: "wf_1",
  agent_id: "agent_1",
  actor_id: "actor_1",
  state: "failed",
  current_step_id: null,
  execution_mode: "live",
  attempt_count: 3,
  error: { code: "RATE_LIMITED", message: "Slow down." },
  artifacts: [],
  created_at: "2026-11-20T00:00:00Z",
  updated_at: "2026-11-20T00:00:00Z",
  started_at: "2026-11-20T00:00:00Z",
  finished_at: "2026-11-20T00:00:00Z",
};

describe("run attempt succeeded error_code", () => {
  it("rejects a succeeded attempt carrying an error_code", () => {
    const result = run.safeParse({
      ...baseRun,
      attempts: [
        {
          attempt_id: "att_1",
          number: 1,
          state: "succeeded",
          error_code: "TIMEOUT",
        },
        {
          attempt_id: "att_2",
          number: 2,
          state: "failed",
          error_code: "RATE_LIMITED",
        },
      ],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual([
        "attempts",
        0,
        "error_code",
      ]);
    }
  });

  it("accepts failed with a code and succeeded with null", () => {
    const result = run.safeParse({
      ...baseRun,
      state: "succeeded",
      attempt_count: 2,
      error: null,
      attempts: [
        {
          attempt_id: "att_1",
          number: 1,
          state: "failed",
          error_code: "TIMEOUT",
        },
        {
          attempt_id: "att_2",
          number: 2,
          state: "succeeded",
          error_code: null,
        },
      ],
    });
    expect(result.success).toBe(true);
  });
});
