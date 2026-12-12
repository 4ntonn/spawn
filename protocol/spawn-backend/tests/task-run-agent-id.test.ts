import { describe, expect, it } from "vitest";
import { task } from "../../src/api/schemas";

function makeTask(runAgentId?: string) {
  return {
    task_id: "task-1",
    agent_id: "agent-1",
    brief: "Complete the task",
    visibility: "private" as const,
    run: {
      run_id: "run-1",
      revision: 1,
      state: "succeeded" as const,
      ...(runAgentId !== undefined ? { agent_id: runAgentId } : {}),
    },
  };
}

describe("task.run.agent_id consistency", () => {
  it("accepts matching run.agent_id and omitted run.agent_id", () => {
    expect(task.safeParse(makeTask("agent-1")).success).toBe(true);
    expect(task.safeParse(makeTask(undefined)).success).toBe(true);
  });

  it("rejects mismatched task.run.agent_id", () => {
    const parsed = task.safeParse(makeTask("agent-2"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["run", "agent_id"],
            message: "task.run.agent_id must match task.agent_id",
          }),
        ]),
      );
    }
  });
});
