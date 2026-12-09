import { describe, expect, it } from "vitest";
import { taskLink } from "../../src/api/roomSchemas";

function makeTaskLink(artifactIds: string[]) {
  return {
    task_id: "task-1",
    run_id: "run-1",
    role_id: "role-1",
    agent_id: "agent-1",
    agent_version: 1,
    workflow_id: null,
    state: "succeeded" as const,
    artifact_ids: artifactIds,
    created_at: "2026-12-08T00:00:00Z",
  };
}

describe("taskLink.artifact_ids uniqueness", () => {
  it("accepts distinct artifact IDs", () => {
    const parsed = taskLink.safeParse(makeTaskLink(["art-1", "art-2"]));
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate artifact IDs", () => {
    const parsed = taskLink.safeParse(makeTaskLink(["art-1", "art-1"]));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["artifact_ids"],
            message: "Duplicate artifact_id in taskLink.artifact_ids",
          }),
        ]),
      );
    }
  });
});
