import { describe, expect, it } from "vitest";
import {
  coordinatorPlanningPrompt,
  coordinatorWorkDecisionPrompt,
} from "../src/core/coordinator-contract";

// A goal made only of blank-rendering characters renders as nothing, but
// String.prototype.trim() does not strip any of them, so the
// `goal.trim().length > 0` gates in coordinatorWorkDecisionPrompt() and
// coordinatorPlanningPrompt() pass and the invisible goal is embedded
// verbatim in the model prompt.
const BLANK_GOAL =
  "\u2800" + // BRAILLE PATTERN BLANK
  "\u200B" + // ZERO WIDTH SPACE
  "\u115F" + // HANGUL CHOSEONG FILLER
  "\u1160" + // HANGUL JUNGSEONG FILLER
  "\u3164" + // HANGUL FILLER
  "\uFFA0" + // HALFWIDTH HANGUL FILLER
  "\u00AD" + // SOFT HYPHEN
  "\u034F" + // COMBINING GRAPHEME JOINER
  "\u2060"; // WORD JOINER

describe("coordinator goal must contain visible text", () => {
  it("rejects a blank-rendering-only goal in the work-decision prompt", () => {
    expect(() =>
      coordinatorWorkDecisionPrompt(BLANK_GOAL, "coding", "1000", "100"),
    ).toThrow("COORDINATOR_GOAL_INVALID");
  });

  it("rejects a blank-rendering-only goal in the planning prompt", () => {
    expect(() =>
      coordinatorPlanningPrompt(BLANK_GOAL, "research", "1000", "100"),
    ).toThrow("COORDINATOR_GOAL_INVALID");
  });

  it("rejects a control/format-only goal in both prompts", () => {
    // Cc/Cf characters outside Default_Ignorable_Code_Point: BEL, NEL,
    // an interlinear annotation anchor and an Egyptian hieroglyph format
    // control. None is stripped by trim(), so each goal below rendered as
    // nothing yet reached the model prompt.
    for (const goal of ["\u0007", "\u0085", "\uFFF9", "\u{13430}", "\u0000\u0007\uFFF9"]) {
      expect(() =>
        coordinatorWorkDecisionPrompt(goal, "coding", "1000", "100"),
      ).toThrow("COORDINATOR_GOAL_INVALID");
      expect(() =>
        coordinatorPlanningPrompt(goal, "research", "1000", "100"),
      ).toThrow("COORDINATOR_GOAL_INVALID");
    }
  });

  it("still accepts a goal with visible text", () => {
    expect(
      coordinatorWorkDecisionPrompt(
        "Fix the bug in S1.",
        "coding",
        "1000",
        "100",
      ),
    ).toContain("Fix the bug in S1.");
    expect(
      coordinatorPlanningPrompt("Summarize S1.", "research", "1000", "100"),
    ).toContain("Summarize S1.");
    // Visible text alongside a newline is still a real goal. The planning
    // prompt writes the goal into a JSON envelope, which escapes the
    // newline, so decode the envelope instead of looking for a literal
    // line break in the prompt text.
    const goal = "Summarize\nS1.";
    const prompt = coordinatorPlanningPrompt(goal, "research", "1000", "100");
    expect(JSON.parse(prompt.split("\n").at(-1)!).goal).toBe(goal);
  });
});
