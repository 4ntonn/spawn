import { describe, expect, it } from "vitest";
import { publicAgent } from "../../src/api/schemas";

function makePublicAgent(
  public_tasks?: Array<{
    task_id: string;
    title: string;
    output: string;
    agent_id: string;
  }>,
) {
  return {
    agent_id: "agent-1",
    name: "Agent One",
    backstory: "Helpful specialist",
    ...(public_tasks !== undefined ? { public_tasks } : {}),
  };
}

describe("schemas publicAgent public_tasks consistency", () => {
  it("accepts a publicAgent with unique tasks owned by the agent", () => {
    expect(publicAgent.safeParse(makePublicAgent()).success).toBe(true);
    expect(
      publicAgent.safeParse(
        makePublicAgent([
          { task_id: "task-1", title: "T1", output: "O1", agent_id: "agent-1" },
          { task_id: "task-2", title: "T2", output: "O2", agent_id: "agent-1" },
        ]),
      ).success,
    ).toBe(true);
  });

  it("rejects duplicate task_id entries in publicAgent.public_tasks", () => {
    const parsed = publicAgent.safeParse(
      makePublicAgent([
        { task_id: "task-1", title: "T1", output: "O1", agent_id: "agent-1" },
        { task_id: "task-1", title: "T2", output: "O2", agent_id: "agent-1" },
      ]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["public_tasks", 1, "task_id"],
            message: "Duplicate task_id in publicAgent public_tasks",
          }),
        ]),
      );
    }
  });

  it("rejects a public_tasks entry whose agent_id does not match the agent", () => {
    const parsed = publicAgent.safeParse(
      makePublicAgent([
        { task_id: "task-1", title: "T1", output: "O1", agent_id: "agent-2" },
      ]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["public_tasks", 0, "agent_id"],
            message: "publicAgent public_tasks.agent_id must match agent_id",
          }),
        ]),
      );
    }
  });
});
