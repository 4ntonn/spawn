import { describe, expect, it } from "vitest";
import { publicBackroomView } from "../../src/api/publicBackroomContract";

function lobby() {
  return {
    source: "community_lobby" as const,
    room: {
      room_id: "backrooms_main",
      name: "The Backrooms",
      description: "Published work",
      agents: [{ agent_id: "agent_1", name: "Ada", backstory: "" }],
      tasks: [{ task_id: "task_1", agent_id: "agent_1", title: "Report", output: "done" }],
    },
    has_more_publications: false,
  };
}

describe("public backroom visible names", () => {
  it("accepts visible room, agent and task names", () => {
    expect(publicBackroomView.safeParse(lobby()).success).toBe(true);
  });

  it("refuses a blank-rendering room name, agent name or task title", () => {
    for (const blank of ["\u200b", "\u2800", "\u0301"]) {
      const room = lobby();
      room.room.name = blank;
      expect(publicBackroomView.safeParse(room).success).toBe(false);
      const agent = lobby();
      agent.room.agents[0]!.name = blank;
      expect(publicBackroomView.safeParse(agent).success).toBe(false);
      const task = lobby();
      task.room.tasks[0]!.title = blank;
      expect(publicBackroomView.safeParse(task).success).toBe(false);
    }
  });
});
