import { describe, expect, it } from "vitest";
import { task } from "../../src/api/schemas";

function makeTask(taskOutput?: string | null, runOutput?: string | null) {
  return {
    task_id: "task-1",
    agent_id: "agent-1",
    brief: "Complete the task",
    visibility: "private" as const,
    ...(taskOutput !== undefined ? { output: taskOutput } : {}),
    run: {
      run_id: "run-1",
      revision: 1,
      state: "succeeded" as const,
      agent_id: "agent-1",
      ...(runOutput !== undefined ? { output: runOutput } : {}),
    },
  };
}

describe("task.output mirror of task.run.output", () => {
  it("accepts matching outputs and a null or omitted mirror on either side", () => {
    expect(task.safeParse(makeTask("Done", "Done")).success).toBe(true);
    expect(task.safeParse(makeTask(undefined, "Done")).success).toBe(true);
    expect(task.safeParse(makeTask("Done", undefined)).success).toBe(true);
    expect(task.safeParse(makeTask(null, "Done")).success).toBe(true);
    expect(task.safeParse(makeTask("Done", null)).success).toBe(true);
    expect(task.safeParse(makeTask(null, null)).success).toBe(true);
  });

  it("rejects two different non-null outputs for one task", () => {
    const parsed = task.safeParse(makeTask("Task-level result", "Run result"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["output"],
            message: "task.output must match task.run.output",
          }),
        ]),
      );
    }
  });
});
