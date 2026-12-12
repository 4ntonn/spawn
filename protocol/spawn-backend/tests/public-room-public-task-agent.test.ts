import { describe, expect, it } from "vitest";
import { publicRoom } from "../../src/api/schemas";

function makeTask(taskId: string, agentId: string) {
  return {
    task_id: taskId,
    title: "Task",
    output: "Done",
    agent_id: agentId,
  };
}

function makeAgent(agentId: string, publicTasks?: ReturnType<typeof makeTask>[]) {
  return {
    agent_id: agentId,
    name: `Agent ${agentId}`,
    backstory: "Backstory",
    ...(publicTasks ? { public_tasks: publicTasks } : {}),
  };
}

describe("schemas publicRoom public_tasks agent identity", () => {
  it("accepts a public_tasks entry owned by its containing agent", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [
        makeAgent("a-1", [makeTask("t-9", "a-1")]),
        makeAgent("a-2", [makeTask("t-8", "a-2")]),
      ],
      tasks: [makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts a public_tasks entry that mirrors a room-level task", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [makeAgent("a-1", [makeTask("t-1", "a-1")])],
      tasks: [makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects another agent's task listed under this agent", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [makeAgent("a-1", [makeTask("t-9", "a-2")]), makeAgent("a-2")],
      tasks: [makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["agents", 0, "public_tasks", 0, "agent_id"],
            message:
              "publicRoom public_tasks.agent_id must match the containing agent.agent_id",
          }),
        ]),
      );
    }
  });

  it("rejects a public_tasks entry naming an agent outside the room", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room",
      description: "Public room",
      agents: [makeAgent("a-1", [makeTask("t-9", "a-9")])],
      tasks: [makeTask("t-1", "a-1")],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["agents", 0, "public_tasks", 0, "agent_id"],
            message:
              "publicRoom public_tasks.agent_id must match the containing agent.agent_id",
          }),
        ]),
      );
    }
  });
});
