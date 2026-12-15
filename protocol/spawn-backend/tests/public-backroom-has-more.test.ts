import { describe, expect, it } from "vitest";
import { publicBackroomView } from "../../src/api/publicBackroomContract";

function lobby(agentCount: number, hasMore: boolean) {
  return {
    source: "community_lobby" as const,
    room: {
      room_id: "backrooms_main",
      name: "The Backrooms",
      description: "Published work",
      agents: Array.from({ length: agentCount }, (_, index) => ({
        agent_id: `agent_${index}`,
        name: `Agent ${index}`,
        backstory: "",
      })),
      tasks: [],
    },
    has_more_publications: hasMore,
  };
}

describe("public backroom has_more_publications", () => {
  it("requires a full 200-publication page before claiming more", () => {
    expect(publicBackroomView.safeParse(lobby(0, false)).success).toBe(true);
    expect(publicBackroomView.safeParse(lobby(200, false)).success).toBe(true);
    expect(publicBackroomView.safeParse(lobby(200, true)).success).toBe(true);
    expect(publicBackroomView.safeParse(lobby(0, true)).success).toBe(false);
    expect(publicBackroomView.safeParse(lobby(199, true)).success).toBe(false);
  });
});
