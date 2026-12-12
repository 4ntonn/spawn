import { describe, expect, it } from "vitest";
import { publicRoom } from "../../src/api/schemas";

function makeRoom(agents: string[], taskAgentId: string) {
  return {
    room_id: "room-1",
    name: "Room",
    description: "Public room",
    agents: agents.map((agentId) => ({
      agent_id: agentId,
      name: `Agent ${agentId}`,
      backstory: "Backstory",
    })),
    tasks: [
      {
        task_id: "t-1",
        title: "Task",
        output: "Done",
        agent_id: taskAgentId,
      },
    ],
  };
}

describe("schemas publicRoom task agent identity", () => {
  it("accepts a room task attributed to a listed agent", () => {
    expect(publicRoom.safeParse(makeRoom(["a-1", "a-2"], "a-2")).success).toBe(
      true,
    );
  });

  it("rejects a room task attributed to an agent outside the room", () => {
    const parsed = publicRoom.safeParse(makeRoom(["a-1"], "a-2"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["tasks", 0, "agent_id"],
            message:
              "publicRoom tasks.agent_id must reference an agent in the room",
          }),
        ]),
      );
    }
  });

  it("rejects a room task when the room lists no agents", () => {
    expect(publicRoom.safeParse(makeRoom([], "a-1")).success).toBe(false);
  });
});
