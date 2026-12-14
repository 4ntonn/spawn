import { describe, expect, it } from "vitest";
import { agent } from "../../src/api/schemas";

const baseAgent = {
  agent_id: "agent-1",
  project_id: "project-1",
  version: 1,
  status: "active",
  name: "Agent One",
  model_route_id: "route-1",
  system_instructions: "Be helpful.",
  backstory: "Spawned for tests.",
  visibility: "public",
} as const;

const BLANK = ["", " ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

describe("retained agent text", () => {
  it("reads trim-only system instructions admitted by the native writer", () => {
    for (const system_instructions of ["\u200b", "\u2800", "\u0007", "Cafe\u0301", "می\u200cروم"]) {
      expect(agent.parse({ ...baseAgent, system_instructions }).system_instructions).toBe(system_instructions);
    }
  });
  it("preserves empty and multilingual backstories used by native agent creation", () => {
    for (const backstory of ["", "  ", "\u200b", "Cafe\u0301", "می\u200cروم"]) {
      expect(agent.parse({ ...baseAgent, backstory }).backstory).toBe(backstory);
    }
  });
});
