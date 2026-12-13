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
  });
});
