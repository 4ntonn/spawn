import { describe, expect, it } from "vitest";
import { taskLink } from "../../src/api/roomSchemas";

function makeTaskLink(overrides: Record<string, unknown> = {}) {
  return {
    task_id: "task-1",
    run_id: "run-1",
    role_id: "role-1",
    agent_id: "agent-1",
    agent_version: 1,
    workflow_id: "wf-1",
    state: "succeeded" as const,
    artifact_ids: ["art-1"],
    created_at: "2026-12-13T00:00:00Z",
    ...overrides,
  };
}

describe("taskLink identifiers", () => {
  it("accepts visible identifiers and a null workflow_id", () => {
    expect(taskLink.safeParse(makeTaskLink()).success).toBe(true);
    expect(taskLink.safeParse(makeTaskLink({ workflow_id: null })).success).toBe(
      true,
    );
  });

  it("rejects blank-rendering identifiers", () => {
    for (const field of [
      "task_id",
      "run_id",
      "role_id",
      "agent_id",
      "workflow_id",
    ]) {
      for (const blank of ["", "   ", "\u2800", "\u200b"]) {
        const parsed = taskLink.safeParse(makeTaskLink({ [field]: blank }));
        expect(parsed.success, `${field}=${JSON.stringify(blank)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ path: [field] }),
            ]),
          );
        }
      }
    }
  });

  it("rejects a blank-rendering artifact_id", () => {
    const parsed = taskLink.safeParse(
      makeTaskLink({ artifact_ids: ["art-1", "\u2800"] }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["artifact_ids", 1] }),
        ]),
      );
    }
  });
});
