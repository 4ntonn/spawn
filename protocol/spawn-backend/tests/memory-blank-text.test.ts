import { describe, expect, it } from "vitest";
import { memory } from "../../src/api/schemas";

const baseMemory = {
  memory_id: "mem-1",
  agent_id: "agent-1",
  scope: "room",
  visibility: "private" as const,
  text: "Observed fact",
  trust: "tool_observed" as const,
  provenance: [{ kind: "tool_call", id: "prov-1" }],
};

describe("memory scope/text visible-text guards", () => {
  it("accepts visible scope and text, including blank-rendering padding", () => {
    expect(memory.safeParse(baseMemory).success).toBe(true);
    expect(
      memory.safeParse({
        ...baseMemory,
        scope: "\u200broom\u2800",
        text: " \uFFF9Observed fact\u{13430} ",
      }).success,
    ).toBe(true);
  });

  it("rejects unnamed scope while preserving retained text", () => {
    for (const bad of [
      "",
      "   ",
      "\u200b",
      "\u2800",
      "\u0085",
      "\u0007",
      "\uFFF9",
      "\u{13430}",
    ]) {
      const badScope = memory.safeParse({ ...baseMemory, scope: bad });
      expect(badScope.success).toBe(false);
      if (!badScope.success) {
        expect(badScope.error.issues[0]?.path).toEqual(["scope"]);
      }
      const badText = memory.safeParse({ ...baseMemory, text: bad });
      expect(badText.success).toBe(true);
    }
  });
});
