import { describe, expect, it } from "vitest";
import { publicAgent, publicRoom, publicTask } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];

function makeTask(overrides: Record<string, unknown> = {}) {
  return { task_id: "task-1", title: "Weekly summary", output: "Done", agent_id: "agent-1", ...overrides };
}
function makeAgent(overrides: Record<string, unknown> = {}) {
  return { agent_id: "agent-1", name: "Agent One", backstory: "Backstory", ...overrides };
}
function makeRoom(overrides: Record<string, unknown> = {}) {
  return { room_id: "room-1", name: "Room One", description: "Public room", agents: [makeAgent()], tasks: [makeTask()], ...overrides };
}

describe("retained public prose", () => {
  it("keeps outputs admitted by the native trim-only completion writer", () => {
    for (const output of ["\u200b", "\u2800", "\u0007", "Cafe\u0301"]) {
      expect(publicTask.parse(makeTask({ output })).output).toBe(output);
    }
  });
  it("keeps empty public backstory and retained publication titles/names", () => {
    expect(publicAgent.parse(makeAgent({ backstory: "" })).backstory).toBe("");
    for (const title of ["\u200b", "\u2800", "Cafe\u0301"]) {
      expect(publicTask.parse(makeTask({ title })).title).toBe(title);
      expect(publicRoom.parse(makeRoom({ name: title })).name).toBe(title);
    }
  });
});
