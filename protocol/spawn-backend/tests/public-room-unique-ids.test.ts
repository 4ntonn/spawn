import { describe, expect, it } from "vitest";
import { publicRoom } from "../../src/api/schemas";

function makeAgent(agentId: string) {
  return {
    agent_id: agentId,
    name: `Agent ${agentId}`,
    backstory: "Backstory",
  };
}

function makeTask(taskId: string, agentId: string) {
  return {
    task_id: taskId,
    title: "Task",
    prompt: "Do work",
    output: "Done",
    agent_id: agentId,
  };
}

function makeAgentWithTasks(agentId: string, taskIds: string[]) {
  return {
    ...makeAgent(agentId),
    public_tasks: taskIds.map((taskId) => makeTask(taskId, agentId)),
  };
}

describe("schemas publicRoom uniqueness", () => {
  it("accepts distinct agent_ids and task_ids", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [makeAgent("a-1"), makeAgent("a-2")],
      tasks: [makeTask("t-1", "a-1"), makeTask("t-2", "a-2")],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate agent_id in agents", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [makeAgent("a-1"), makeAgent("a-1")],
      tasks: [makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["agents", 1, "agent_id"],
            message: "Duplicate agent_id in publicRoom agents",
          }),
        ]),
      );
    }
  });

  it("rejects duplicate task_id in tasks", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [makeAgent("a-1")],
      tasks: [makeTask("t-1", "a-1"), makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["tasks", 1, "task_id"],
            message: "Duplicate task_id in publicRoom tasks",
          }),
        ]),
      );
    }
  });

  it("rejects a duplicate task_id inside one agent's public_tasks", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [makeAgentWithTasks("a-1", ["t-9", "t-9"])],
      tasks: [makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["agents", 0, "public_tasks", 1, "task_id"],
            message: "Duplicate task_id in publicRoom public_tasks",
          }),
        ]),
      );
    }
  });

  it("rejects the same task_id under two agents' public_tasks", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [
        makeAgentWithTasks("a-1", ["t-9"]),
        makeAgentWithTasks("a-2", ["t-9"]),
      ],
      tasks: [makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["agents", 1, "public_tasks", 0, "task_id"],
            message: "Duplicate task_id in publicRoom public_tasks",
          }),
        ]),
      );
    }
  });

  it("accepts a public_tasks entry that mirrors a room-level task", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [makeAgentWithTasks("a-1", ["t-1"])],
      tasks: [makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(true);
  });
});
