import { describe, expect, it } from "vitest";
import {
  coordinatorPlanOutput,
  coordinatorPlanningContract,
  coordinatorReviewSchema,
} from "../src/core/coordinator-contract";

// Lone combining marks (Mn U+0301, Me U+20DD) render as nothing without a
// base character, are not Default_Ignorable, and survive trim(), so a plan
// or review made only of them passed the trim()/min(1) gates while naming
// no summary, specialist, step, or evidence.
const LONE = "\u0301\u20dd";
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
    {
      key: "s",
      name: "Synthesizer",
      instructions: "Write the brief from reviewed findings.",
      role: "synthesizer",
    },
  ],
  steps: [
    {
      step_id: "find",
      brief: "Cite S1 facts.",
      specialist_key: "r",
      depends_on: [],
    },
    {
      step_id: "write",
      brief: "Synthesize.",
      specialist_key: "s",
      depends_on: ["find"],
    },
  ],
};

describe("coordinator plan lone combining marks", () => {
  it.each([
    ["summary", { ...plan, summary: LONE }],
    [
      "specialist name",
      {
        ...plan,
        specialists: [
          { ...plan.specialists[0], name: LONE },
          plan.specialists[1],
        ],
      },
    ],
    [
      "specialist instructions",
      {
        ...plan,
        specialists: [
          { ...plan.specialists[0], instructions: LONE },
          plan.specialists[1],
        ],
      },
    ],
    [
      "step brief",
      { ...plan, steps: [{ ...plan.steps[0], brief: LONE }, plan.steps[1]] },
    ],
  ])(
    "rejects a plan whose %s is only lone combining marks",
    (_field, value) => {
      expect(() =>
        coordinatorPlanOutput(JSON.stringify(value), contract()),
      ).toThrow();
    },
  );

  it("rejects review evidence of only lone combining marks", () => {
    expect(
      coordinatorReviewSchema.safeParse({
        decision: "approve",
        candidate_hash: "sha256:" + "a".repeat(64),
        evidence: LONE,
      }).success,
    ).toBe(false);
  });

  it("still accepts visible text carrying combining marks", () => {
    const accented = {
      ...plan,
      summary: "Re\u0301sume\u0301 the cited facts.",
    };
    expect(coordinatorPlanOutput(JSON.stringify(accented), contract())).toEqual(
      accented,
    );
  });
});
