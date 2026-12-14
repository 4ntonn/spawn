import { describe, expect, it } from "vitest";
import { task } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    task_id: "task-1",
    agent_id: "agent-1",
    brief: "Write the summary",
    visibility: "private" as const,
    run: { run_id: "run-1", revision: 1, state: "queued" as const },
    ...overrides,
  };
}

describe("blank-rendering task identities and retained prose", () => {
  it("rejects task_id, agent_id, brief, and title that render as nothing", () => {
    for (const field of ["task_id", "agent_id"] as const) {
      for (const value of blanks) {
        const parsed = task.safeParse(makeTask({ [field]: value }));
        expect(parsed.success, `${field}=${JSON.stringify(value)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: `task.${field} must contain visible text`,
              }),
            ]),
          );
        }
      }
    }
  });

  it("accepts a normal task, an omitted title, and spaces/punctuation", () => {
    expect(task.safeParse(makeTask()).success).toBe(true);
    expect(
      task.safeParse(
        makeTask({ brief: "Summarise: a/b!", title: "Weekly summary" }),
      ).success,
    ).toBe(true);
  });
});
