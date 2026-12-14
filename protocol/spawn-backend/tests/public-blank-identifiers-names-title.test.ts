import { describe, expect, it } from "vitest";
import { publicAgent, publicRoom, publicTask } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    task_id: "task-1",
    title: "Weekly summary",
    output: "Done",
    agent_id: "agent-1",
    ...overrides,
  };
}

function makeAgent(overrides: Record<string, unknown> = {}) {
  return {
    agent_id: "agent-1",
    name: "Agent One",
    backstory: "Backstory",
    ...overrides,
  };
}

function makeRoom(overrides: Record<string, unknown> = {}) {
  return {
    room_id: "room-1",
    name: "Room One",
    description: "Public room",
    agents: [makeAgent()],
    tasks: [makeTask()],
    ...overrides,
  };
}

describe("blank-rendering public task/room identifiers, name and title", () => {
  it("rejects publicTask task_id and agent_id that render as nothing", () => {
    for (const field of ["task_id", "agent_id"] as const) {
      for (const value of blanks) {
        const parsed = publicTask.safeParse(makeTask({ [field]: value }));
        expect(parsed.success, `${field}=${JSON.stringify(value)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: `publicTask.${field} must contain visible text`,
              }),
            ]),
          );
        }
      }
    }
  });

  it("rejects publicRoom room_id that render as nothing", () => {
    for (const field of ["room_id"] as const) {
      for (const value of blanks) {
        const parsed = publicRoom.safeParse(makeRoom({ [field]: value }));
        expect(parsed.success, `${field}=${JSON.stringify(value)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: `publicRoom.${field} must contain visible text`,
              }),
            ]),
          );
        }
      }
    }
  });

  it("accepts normal public objects and spaces/punctuation", () => {
    expect(publicTask.safeParse(makeTask()).success).toBe(true);
    expect(publicAgent.safeParse(makeAgent()).success).toBe(true);
    expect(publicRoom.safeParse(makeRoom()).success).toBe(true);
    expect(
      publicRoom.safeParse(
        makeRoom({ name: "Room: a/b!", tasks: [makeTask({ title: "Q&A #1" })] }),
      ).success,
    ).toBe(true);
  });
});
