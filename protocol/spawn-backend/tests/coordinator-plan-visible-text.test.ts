import { describe, expect, it } from "vitest";
import {
  coordinatorPlanOutput,
  coordinatorPlanningContract,
  coordinatorReviewSchema,
} from "../src/core/coordinator-contract";

// trim() does not strip blank-rendering characters, so a plan whose
// summary, specialist name/instructions and step brief are made only of
// them passed the trim()/min(1) gates while rendering as nothing. The
// goal gate in the same file already refuses such text; the model-output
// schemas must too, including for the review evidence.
const BLANKS = ["\u2800", "\u200B", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];
const contract = () => coordinatorPlanningContract("research", "1000", "100");
const plan = {
  summary: "Find cited facts, then synthesize.",
  specialists: [
    {
      key: "r",
      name: "Researcher",
      instructions: "Extract cited facts from S1.",
      role: "researcher",
    },
  ],
  steps: [
    {
      step_id: "find",
      brief: "Cite S1 facts.",
      specialist_key: "r",
      depends_on: [],
    },
  ],
};

describe("coordinator plan text must contain visible text", () => {
  it.each(BLANKS)("rejects a blank-rendering-only summary %j", (blank) => {
    expect(() =>
      coordinatorPlanOutput(
        JSON.stringify({ ...plan, summary: blank }),
        contract(),
      ),
    ).toThrow();
  });

  it.each(BLANKS)(
    "rejects a blank-rendering-only specialist name %j",
    (blank) => {
      const value = {
        ...plan,
        specialists: [{ ...plan.specialists[0], name: blank }],
      };
      expect(() =>
        coordinatorPlanOutput(JSON.stringify(value), contract()),
      ).toThrow();
    },
  );

  it.each(BLANKS)(
    "rejects blank-rendering-only specialist instructions %j",
    (blank) => {
      const value = {
        ...plan,
        specialists: [{ ...plan.specialists[0], instructions: blank }],
      };
      expect(() =>
        coordinatorPlanOutput(JSON.stringify(value), contract()),
      ).toThrow();
    },
  );

  it.each(BLANKS)("rejects a blank-rendering-only step brief %j", (blank) => {
    const value = { ...plan, steps: [{ ...plan.steps[0], brief: blank }] };
    expect(() =>
      coordinatorPlanOutput(JSON.stringify(value), contract()),
    ).toThrow();
  });

  it.each(BLANKS)("rejects blank-rendering-only review evidence %j", (blank) => {
    expect(
      coordinatorReviewSchema.safeParse({
        decision: "approve",
        candidate_hash: "sha256:" + "a".repeat(64),
        evidence: blank,
      }).success,
    ).toBe(false);
  });

  it("still accepts visible text containing a joiner", () => {
    const value = {
      ...plan,
      steps: [{ ...plan.steps[0], brief: "Cite S1\u200C facts." }],
    };
    expect(coordinatorPlanOutput(JSON.stringify(value), contract())).toEqual(
      value,
    );
  });
});
