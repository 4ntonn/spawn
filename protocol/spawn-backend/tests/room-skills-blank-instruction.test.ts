import { describe, expect, it } from "vitest";
import { roomSkillsBody } from "../src/core/room-skills";

describe("room skill instructions", () => {
  it("refuses blank-rendering-only skill and stage instructions", () => {
    for (const instructions of ["\u200b\u2060", "\u2800", "\u0301"]) {
      expect(roomSkillsBody.safeParse({
        expected_revision: 1,
        skills: [{ skill_id: "review", instructions }],
      }).success).toBe(false);
      expect(roomSkillsBody.safeParse({
        expected_revision: 1,
        stage_instructions: { draft: instructions },
      }).success).toBe(false);
    }
  });

  it("keeps visible instructions with shaping characters", () => {
    expect(roomSkillsBody.safeParse({
      expected_revision: 1,
      skills: [{ skill_id: "review", instructions: "Review cafe\u0301 notes" }],
    }).success).toBe(true);
  });
});
