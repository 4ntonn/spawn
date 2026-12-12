import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  coordinatorPlanJsonSchema,
  coordinatorPlanOutput,
  coordinatorPlanningContract,
  coordinatorPlanningResponseFormat,
  coordinatorPlanningSchemaSize,
  coordinatorStructuredOutput,
  coordinatorWorkDecisionContract,
  coordinatorWorkDecisionJsonSchema,
  coordinatorWorkDecisionOutput,
  type CoordinatorWorkDecisionOutputContract,
} from "../src/core/coordinator-contract";

function expectInvalidContract(fn: () => unknown) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({
    code: "COORDINATOR_OUTPUT_CONTRACT_INVALID",
    status: 422,
  });
}

const validPlan = JSON.stringify({
  summary: "Find cited facts.",
  specialists: [
    { key: "r", name: "Researcher", instructions: "Cite S1.", role: "researcher" },
  ],
  steps: [
    { step_id: "find", brief: "Cite S1.", specialist_key: "r", depends_on: [] },
  ],
});

const twoStepCodingDecision = JSON.stringify({
  assessment: {
    required_capabilities: ["coding.diff_review"],
    unmet_requirements: [],
    requires_additional_authority: false,
    rationale: "Supplied code suffices.",
  },
  plan: {
    summary: "Review and patch.",
    specialists: [
      { key: "b", name: "Builder", instructions: "Patch.", role: "builder" },
      { key: "v", name: "Reviewer", instructions: "Check.", role: "reviewer" },
    ],
    steps: [
      { step_id: "s1", brief: "Patch.", specialist_key: "b", depends_on: [] },
      { step_id: "s2", brief: "Check.", specialist_key: "v", depends_on: ["s1"] },
    ],
  },
});

const videoDecision = JSON.stringify({
  assessment: {
    required_capabilities: ["coding.diff_review"],
    unmet_requirements: [],
    requires_additional_authority: false,
    rationale: "Supplied code suffices.",
  },
  plan: {
    summary: "Cut video.",
    specialists: [
      { key: "d", name: "Director", instructions: "Direct.", role: "director" },
    ],
    steps: [
      { step_id: "s1", brief: "Cut.", specialist_key: "d", depends_on: [] },
    ],
  },
});

describe("coordinator-contract single-read and hostile Proxy/getter guards", () => {
  it("refuses revoked Proxy and throwing-getter contracts with COORDINATOR_OUTPUT_CONTRACT_INVALID (422)", () => {
    const plan = coordinatorPlanningContract("research", "1000", "100");
    const decision = coordinatorWorkDecisionContract("coding", "1000", "100");

    const revoked = Proxy.revocable(plan, {});
    revoked.revoke();

    const throwingPlan = {
      ...plan,
      get max_steps(): number {
        throw new Error("contract getter exploded");
      },
    };
    const throwingDecision = {
      ...decision,
      get room_kind(): "coding" {
        throw new Error("decision getter exploded");
      },
    };

    for (const bad of [revoked.proxy, throwingPlan, throwingDecision]) {
      expectInvalidContract(() => coordinatorPlanJsonSchema(bad as never));
      expectInvalidContract(() => coordinatorPlanOutput(validPlan, bad as never));
      expectInvalidContract(() => coordinatorWorkDecisionJsonSchema(bad as never));
      expectInvalidContract(() =>
        coordinatorWorkDecisionOutput(twoStepCodingDecision, bad as never),
      );
      expectInvalidContract(() => coordinatorPlanningResponseFormat(bad as never));
      expectInvalidContract(() => coordinatorPlanningSchemaSize(bad as never));
      expectInvalidContract(() => coordinatorStructuredOutput(validPlan, bad as never));
    }
  });

  it("reads contract once in coordinatorWorkDecisionJsonSchema so mutating getters cannot widen max_steps or switch room_kind", () => {
    let stepReads = 0;
    const flippingSteps: CoordinatorWorkDecisionOutputContract = {
      kind: "coordinator_work_decision_json_v1",
      room_kind: "coding",
      get max_steps() {
        stepReads++;
        // On multi-read code, checkedOutputContract sees 1, then { ...contract } widens to 3.
        return stepReads === 1 ? 1 : 3;
      },
    };
    const schema = coordinatorWorkDecisionJsonSchema(flippingSteps);
    expect(stepReads).toBe(1);
    const planSchemaObj = schema.properties.plan.anyOf[0] as {
      properties: { steps: { maxItems: number } };
    };
    expect(planSchemaObj.properties.steps.maxItems).toBe(1);

    let kindReads = 0;
    const flippingKind = {
      kind: "coordinator_work_decision_json_v1" as const,
      max_steps: 1,
      get room_kind() {
        kindReads++;
        // On multi-read code, checkedOutputContract sees "coding", then { ...contract } switches to "video".
        return (kindReads === 1 ? "coding" : "video") as "coding";
      },
    };
    const kindSchema = coordinatorWorkDecisionJsonSchema(flippingKind);
    expect(kindReads).toBe(1);
    const roleEnum = (
      kindSchema.properties.plan.anyOf[0] as {
        properties: {
          specialists: { items: { properties: { role: { enum: readonly string[] } } } };
        };
      }
    ).properties.specialists.items.properties.role.enum;
    expect(roleEnum).toEqual(["builder", "reviewer"]);
  });

  it("reads contract once in coordinatorWorkDecisionOutput so mutating getters cannot widen step budget or admit video roles", () => {
    let stepReads = 0;
    const flippingSteps: CoordinatorWorkDecisionOutputContract = {
      kind: "coordinator_work_decision_json_v1",
      room_kind: "coding",
      get max_steps() {
        stepReads++;
        // On multi-read code, checkedOutputContract sees 1, then { ...contract } widens to 3
        // and mistakenly accepts a 2-step plan.
        return stepReads === 1 ? 1 : 3;
      },
    };
    expect(() =>
      coordinatorWorkDecisionOutput(twoStepCodingDecision, flippingSteps),
    ).toThrow(expect.objectContaining({ code: "INVALID_MODEL_OUTPUT", status: 502 }));
    expect(stepReads).toBe(1);

    let kindReads = 0;
    const flippingKind = {
      kind: "coordinator_work_decision_json_v1" as const,
      max_steps: 1,
      get room_kind() {
        kindReads++;
        // On multi-read code, checkedOutputContract sees "coding", then { ...contract } switches to "video"
        // and mistakenly accepts a video director plan.
        return (kindReads === 1 ? "coding" : "video") as "coding";
      },
    };
    expect(() =>
      coordinatorWorkDecisionOutput(videoDecision, flippingKind),
    ).toThrow(expect.objectContaining({ code: "INVALID_MODEL_OUTPUT", status: 502 }));
    expect(kindReads).toBe(1);
  });
});
