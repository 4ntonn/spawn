import { describe, expect, it } from "vitest";
import { publicRoom } from "../../src/api/schemas";

function makeTask(overrides: Record<string, string> = {}) {
  return {
    task_id: "t-1",
    title: "Task",
    output: "Done",
    agent_id: "a-1",
    ...overrides,
  };
}
function makeRoom(publicTask: ReturnType<typeof makeTask>) {
  return {
    room_id: "room-1",
    name: "Room",
    description: "Public room",
    agents: [
      {
        agent_id: "a-1",
        name: "Agent a-1",
        backstory: "Backstory",
        public_tasks: [publicTask],
      },
    ],
    tasks: [makeTask()],
  };
}

describe("schemas publicRoom mirrored public_tasks", () => {
  it("accepts a public_tasks entry that exactly mirrors the room task", () => {
    expect(publicRoom.safeParse(makeRoom(makeTask())).success).toBe(true);
  });

  it("accepts a public_tasks entry with no room-level counterpart", () => {
    expect(
      publicRoom.safeParse(makeRoom(makeTask({ task_id: "t-9" }))).success,
    ).toBe(true);
  });

  it("rejects a mirrored task_id carrying a different title or output", () => {
    for (const overrides of [{ title: "Other" }, { output: "Different" }] as Record<string, string>[]) {
      const parsed = publicRoom.safeParse(makeRoom(makeTask(overrides)));
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["agents", 0, "public_tasks", 0, "task_id"],
            }),
          ]),
        );
      }
    }
  });
});
