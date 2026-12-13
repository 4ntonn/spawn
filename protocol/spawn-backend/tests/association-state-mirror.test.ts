import { describe, expect, it } from "vitest";
import { association } from "../../src/api/roomSchemas";

function makeAssociation(linkState: string, runState: string) {
  return {
    room: {
      room_id: "room-1",
      project_id: "proj-1",
      revision: 1,
      kind: "coding" as const,
      name: "Room",
      description: "Desc",
      visibility: "private" as const,
      brief: "Brief",
      config: {
        kind: "coding" as const,
        language: "ts",
        repository_label: null,
      },
      roles: [],
      context: [],
      linked_tasks: [],
      artifacts: [],
      capabilities: [],
      session: null,
      created_at: "2026-12-08T00:00:00Z",
      updated_at: "2026-12-08T00:00:00Z",
    },
    task: {
      task_id: "task-1",
      agent_id: "agent-1",
      brief: "Do work",
      visibility: "private" as const,
      run: {
        run_id: "run-1",
        revision: 1,
        state: runState,
      },
    },
    association: {
      task_id: "task-1",
      run_id: "run-1",
      role_id: "role-1",
      agent_id: "agent-1",
      agent_version: 1,
      workflow_id: null,
      state: linkState,
      artifact_ids: [],
      created_at: "2026-12-08T00:00:00Z",
    },
  };
}

describe("association state mirror", () => {
  it("accepts a link state matching the linked run state", () => {
    expect(association.safeParse(makeAssociation("succeeded", "succeeded")).success).toBe(true);
    expect(association.safeParse(makeAssociation("running", "running")).success).toBe(true);
  });

  it("rejects a link state that disagrees with the linked run state", () => {
    const parsed = association.safeParse(makeAssociation("failed", "succeeded"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["association", "state"],
            message: "association.state must match task.run.state",
          }),
        ]),
      );
    }
  });
});
