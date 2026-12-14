import { describe, expect, it } from "vitest";
import { roomSkillsBody } from "../src/core/room-skills";

describe("room skill instructions", () => {
  it("accepts a visible skill and stage instruction", () => {
    expect(
      roomSkillsBody.safeParse({
        expected_revision: 1,
        skills: [{ skill_id: "check", instructions: "Run the bounded check." }],
        stage_instructions: { build: "Cafe\u0301 first, then build." },
      }).success,
    ).toBe(true);
  });

  it("refuses an instruction of only blank-rendering characters or lone marks", () => {
    for (const instructions of ["\u2800", "\u200b\ufeff", "\u0301", "\u20d0"]) {
      expect(
        roomSkillsBody.safeParse({
          expected_revision: 1,
          skills: [{ skill_id: "check", instructions }],
        }).success,
      ).toBe(false);
      expect(
        roomSkillsBody.safeParse({
          expected_revision: 1,
          stage_instructions: { build: instructions },
        }).success,
      ).toBe(false);
    }
  });
});
