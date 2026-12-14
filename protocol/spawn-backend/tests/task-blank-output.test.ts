import { describe, expect, it } from "vitest";
import { task } from "../../src/api/schemas";

const baseTask = {
  task_id: "task-1",
  agent_id: "agent-1",
  brief: "Do the thing",
  visibility: "private" as const,
  run: { run_id: "run-1", revision: 1, state: "succeeded" as const },
};

describe("retained task output", () => {
  it("keeps absent/null results and successful trim-only output readable", () => {
    expect(task.safeParse(baseTask).success).toBe(true);
    expect(task.safeParse({ ...baseTask, output: null }).success).toBe(true);
    for (const output of ["\u200b", "\u2800", "\u0007", "Cafe\u0301"]) {
      const value = { ...baseTask, output, run: { ...baseTask.run, output } };
      expect(task.parse(value).output).toBe(output);
      expect(task.safeParse({ ...value, output: "different" }).success).toBe(false);
    }
  });
  it("preserves briefs and optional titles admitted by their original writers", () => {
    for (const brief of ["\u200b", "\u2800", "\u0007"]) {
      const parsed = task.parse({ ...baseTask, brief, title: brief });
      expect(parsed.brief).toBe(brief);
      expect(parsed.title).toBe(brief);
    }
  });
});
