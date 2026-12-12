import { describe, expect, it } from "vitest";
import {
  coordinatorWorkDecisionContract,
  coordinatorWorkDecisionOutput,
} from "../src/core/coordinator-contract";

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
    { step_id: "find", brief: "Cite S1 facts.", specialist_key: "r", depends_on: [] },
    {
      step_id: "write",
      brief: "Synthesize.",
      specialist_key: "s",
      depends_on: ["find"],
    },
  ],
};
const contract = () => coordinatorWorkDecisionContract("research", "1000", "100");
const clean = {
  required_capabilities: ["research.cited_findings"],
  unmet_requirements: [] as string[],
  requires_additional_authority: false,
  rationale: "Supplied sources suffice.",
};

describe("coordinator work decision consistency", () => {
  it("accepts a clean assessment with a plan, and an honest stop without one", () => {
    expect(
      coordinatorWorkDecisionOutput(
        JSON.stringify({ assessment: clean, plan }),
        contract(),
      ).plan,
    ).toEqual(plan);
    const stop = {
      ...clean,
      unmet_requirements: ["Needs web browsing"],
      requires_additional_authority: true,
    };
    expect(
      coordinatorWorkDecisionOutput(
        JSON.stringify({ assessment: stop, plan: null }),
        contract(),
      ).plan,
    ).toBeNull();
  });

  it("rejects a plan paired with unmet requirements or added authority", () => {
    // The prompt's contract: an indispensable unmet need means plan:null;
    // otherwise unmet_requirements is [] and authority is false. A plan
    // beside either flag would let execution proceed on a decision that
    // simultaneously declares it cannot be done locally.
    for (const assessment of [
      { ...clean, unmet_requirements: ["Needs web browsing"] },
      { ...clean, requires_additional_authority: true },
      { ...clean, required_capabilities: [] as string[] },
    ]) {
      expect(() =>
        coordinatorWorkDecisionOutput(
          JSON.stringify({ assessment, plan }),
          contract(),
        ),
      ).toThrow(/COORDINATOR_WORK_DECISION_INVALID/);
    }
  });
});
