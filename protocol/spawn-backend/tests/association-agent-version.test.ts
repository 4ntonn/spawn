import { describe, expect, it } from "vitest";
import { association } from "../../src/api/roomSchemas";

function makeAssociation(runAgentVersion?: number, linkAgentVersion = 2) {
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
        state: "succeeded" as const,
        ...(runAgentVersion !== undefined
          ? { agent_version: runAgentVersion }
          : {}),
      },
    },
    association: {
      task_id: "task-1",
      run_id: "run-1",
      role_id: "role-1",
      agent_id: "agent-1",
      agent_version: linkAgentVersion,
      workflow_id: null,
      state: "succeeded" as const,
      artifact_ids: [],
      created_at: "2026-12-08T00:00:00Z",
    },
  };
}

describe("association agent_version consistency", () => {
  it("accepts matching agent_version and omitted run.agent_version", () => {
    expect(association.safeParse(makeAssociation(2, 2)).success).toBe(true);
    expect(association.safeParse(makeAssociation(undefined, 2)).success).toBe(
      true,
    );
  });

  it("rejects mismatched association.agent_version and task.run.agent_version", () => {
    expect(association.safeParse(makeAssociation(3, 2)).success).toBe(false);
  });
});
