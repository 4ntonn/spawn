import { describe, expect, it } from "vitest";
import {
  characterJob,
  characterStatus,
} from "../../src/api/characterMediaSchemas";

const baseJob = {
  job_id: "job_1",
  revision: 1,
  kind: "image" as const,
  model: "recraft/recraft-v4",
  stopped: false,
  reservation: "settled" as const,
  held_micro_usd: "1000",
  actual_micro_usd: "1000",
  artifact_ids: ["art_1"],
  cancel_capability: "stop_future_steps_only" as const,
  bank_state: "settled" as const,
};

describe("characterJob error_code matches terminal state", () => {
  it("rejects a completed job carrying an error_code", () => {
    for (const error_code of ["provider_timeout", "", " ", "\u2800"]) {
      const parsed = characterJob.safeParse({
        ...baseJob,
        state: "completed" as const,
        error_code,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(
          parsed.error.issues.some(
            (issue) =>
              issue.path.join(".") === "error_code" &&
              issue.message ===
                "completed character jobs must not carry an error_code",
          ),
        ).toBe(true);
    }
    expect(
      characterJob.safeParse({
        ...baseJob,
        state: "completed" as const,
        error_code: null,
      }).success,
    ).toBe(true);
  });

  it("rejects a completed job with no artifacts", () => {
    const parsed = characterJob.safeParse({
      ...baseJob,
      state: "completed" as const,
      error_code: null,
      artifact_ids: [],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(
        parsed.error.issues.some(
          (issue) =>
            issue.path.join(".") === "artifact_ids" &&
            issue.message ===
              "completed character jobs must carry at least one artifact_id",
        ),
      ).toBe(true);
    expect(
      characterJob.safeParse({
        ...baseJob,
        state: "completed" as const,
        error_code: null,
      }).success,
    ).toBe(true);
    for (const state of ["in_progress", "cancelled", "expired"] as const) {
      expect(
        characterJob.safeParse({
          ...baseJob,
          state,
          error_code: null,
          artifact_ids: [],
        }).success,
      ).toBe(true);
    }
  });

  it("rejects a failed job without a visible error_code", () => {
    for (const error_code of [null, "", " ", "\u200b", "\u2800"]) {
      const parsed = characterJob.safeParse({
        ...baseJob,
        state: "failed" as const,
        reservation: "released" as const,
        actual_micro_usd: null,
        artifact_ids: [],
        bank_state: "released" as const,
        error_code,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(
          parsed.error.issues.some(
            (issue) =>
              issue.path.join(".") === "error_code" &&
              issue.message ===
                "failed character jobs must include a visible error_code",
          ),
        ).toBe(true);
    }
    expect(
      characterJob.safeParse({
        ...baseJob,
        state: "failed" as const,
        reservation: "released" as const,
        actual_micro_usd: null,
        artifact_ids: [],
        bank_state: "released" as const,
        error_code: "provider_timeout",
      }).success,
    ).toBe(true);
  });

  it("rejects reservation and bank_state settling opposite ways", () => {
    for (const [reservation, bank_state] of [
      ["settled", "released"],
      ["released", "settled"],
    ] as const) {
      const parsed = characterJob.safeParse({
        ...baseJob,
        state: "completed" as const,
        error_code: null,
        reservation,
        bank_state,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(
          parsed.error.issues.some(
            (issue) =>
              issue.path.join(".") === "bank_state" &&
              issue.message ===
                "character job reservation and bank_state must not settle opposite ways",
          ),
        ).toBe(true);
    }
    for (const [reservation, bank_state] of [
      ["settled", "settled"],
      ["released", "released"],
      ["held", "claimed"],
      ["settled", "claimed"],
    ] as const) {
      expect(
        characterJob.safeParse({
          ...baseJob,
          state: "completed" as const,
          error_code: null,
          reservation,
          bank_state,
        }).success,
      ).toBe(true);
    }
  });

  it("leaves non-terminal and other terminal states unchanged", () => {
    for (const state of [
      "reserved",
      "submitting",
      "outcome_unknown",
      "pending",
      "in_progress",
      "cancelled",
      "expired",
    ] as const) {
      expect(
        characterJob.safeParse({ ...baseJob, state, error_code: null })
          .success,
      ).toBe(true);
      expect(
        characterJob.safeParse({
          ...baseJob,
          state,
          error_code: "provider_timeout",
        }).success,
      ).toBe(true);
    }
  });
});

describe("characterStatus workflow and job terminal states", () => {
  const workflow = {
    workflow_id: "wf_1",
    room_id: "room_1",
    revision: 1,
    kind: "image" as const,
    execution_mode: "live" as const,
    job_id: "job_1",
    stopped: false,
    result_access_allowed: true,
    created_at: "2026-12-13T00:00:00Z",
    updated_at: "2026-12-13T00:01:00Z",
  };
  const status = (workflowState: string, jobState: string) =>
    characterStatus.safeParse({
      workflow: { ...workflow, state: workflowState },
      job: {
        ...baseJob,
        state: jobState,
        error_code: jobState === "failed" ? "provider_timeout" : null,
      },
    });

  it("accepts matching terminal states and a running workflow", () => {
    for (const [workflowState, jobState] of [
      ["succeeded", "completed"],
      ["failed", "failed"],
      ["failed", "expired"],
      ["cancelled", "cancelled"],
      ["running", "completed"],
    ] as const) {
      expect(status(workflowState, jobState).success).toBe(true);
    }
  });

  it("rejects opposite terminal states", () => {
    for (const [workflowState, jobState] of [
      ["succeeded", "failed"],
      ["succeeded", "cancelled"],
      ["succeeded", "expired"],
      ["failed", "completed"],
      ["failed", "cancelled"],
      ["cancelled", "completed"],
      ["cancelled", "failed"],
      ["cancelled", "expired"],
    ] as const) {
      const parsed = status(workflowState, jobState);
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(
          parsed.error.issues.some(
            (issue) =>
              issue.path.join(".") === "job.state" &&
              issue.message ===
                "character workflow and job must not end opposite ways",
          ),
        ).toBe(true);
    }
  });
});
