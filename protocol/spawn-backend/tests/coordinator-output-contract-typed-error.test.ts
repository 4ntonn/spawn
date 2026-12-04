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
} from "../src/core/coordinator-contract";

// Every other coordinator argument (room kind, budget, goal, prompt version)
// is refused with a typed DomainError; a malformed output contract must be too.
function refusal(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}
function expectTyped(fn: () => unknown) {
  const error = refusal(fn);
  expect(error).toBeInstanceOf(DomainError);
  expect((error as DomainError).code).toBe("COORDINATOR_OUTPUT_CONTRACT_INVALID");
  expect((error as DomainError).status).toBe(422);
}

const plan = coordinatorPlanningContract("research", "1000", "100");
const decision = coordinatorWorkDecisionContract("research", "1000", "100");
const review = { kind: "coordinator_review_json_v1" as const, candidate_hash: "sha256:" + "a".repeat(64) };
const malformedPlans: unknown[] = [
  null,
  "coordinator_plan_json_v2",
  { ...plan, room_kind: "trading" },
  { ...plan, max_steps: 0 },
  { ...plan, max_steps: 99 },
  { ...plan, max_steps: "3" },
  { ...plan, extra: true },
  { kind: "coordinator_plan_json_v2" },
];
const malformedDecisions: unknown[] = [
  null,
  { ...decision, room_kind: "art" },
  { ...decision, max_steps: 0 },
  { ...decision, extra: true },
];
const malformedAny: unknown[] = [
  ...malformedPlans,
  ...malformedDecisions,
  { kind: "unknown_kind" },
  { ...review, candidate_hash: "a".repeat(64) },
  { ...review, extra: true },
];
const validPlan = JSON.stringify({
  summary: "Find cited facts, then synthesize.",
  specialists: [
    { key: "r", name: "Researcher", instructions: "Extract cited facts from S1.", role: "researcher" },
    { key: "s", name: "Synthesizer", instructions: "Write the brief.", role: "synthesizer" },
  ],
  steps: [
    { step_id: "find", brief: "Cite S1 facts.", specialist_key: "r", depends_on: [] },
    { step_id: "write", brief: "Synthesize.", specialist_key: "s", depends_on: ["find"] },
  ],
});
const validDecision = JSON.stringify({
  assessment: {
    required_capabilities: ["research.cited_findings"], unmet_requirements: [],
    requires_additional_authority: false, rationale: "Supplied sources suffice.",
  },
  plan: null,
});

describe("coordinator output contracts", () => {
  it("refuses a malformed plan contract with a typed error in the schema builder and validator", () => {
    for (const value of malformedPlans) {
      expectTyped(() => coordinatorPlanJsonSchema(value as never));
      expectTyped(() => coordinatorPlanOutput(validPlan, value as never));
    }
  });

  it("refuses a malformed work-decision contract with a typed error in the schema builder and validator", () => {
    for (const value of malformedDecisions) {
      expectTyped(() => coordinatorWorkDecisionJsonSchema(value as never));
      expectTyped(() => coordinatorWorkDecisionOutput(validDecision, value as never));
    }
  });

  it("refuses any malformed structured contract with a typed error in the response format, its size and the validator", () => {
    for (const value of malformedAny) {
      expectTyped(() => coordinatorPlanningResponseFormat(value as never));
      expectTyped(() => coordinatorPlanningSchemaSize(value as never));
      expectTyped(() => coordinatorStructuredOutput(validPlan, value as never));
    }
  });

  it("refuses the contract before reading the model output and reports no output diagnostic", () => {
    const updates: unknown[] = [];
    expectTyped(() => coordinatorPlanOutput("not json", { ...plan, max_steps: 0 } as never, (u) => updates.push(u)));
    expectTyped(() => coordinatorStructuredOutput("not json", null as never, (u) => updates.push(u)));
    expect(updates).toEqual([]);
  });

  it("keeps valid contracts and their outputs unchanged", () => {
    expect(coordinatorPlanOutput(validPlan, plan)).toEqual(JSON.parse(validPlan));
    expect(coordinatorStructuredOutput(validPlan, plan)).toEqual(JSON.parse(validPlan));
    expect(coordinatorWorkDecisionOutput(validDecision, decision).plan).toBeNull();
    expect(coordinatorStructuredOutput(validDecision, decision)).toEqual(JSON.parse(validDecision));
    const verdict = { decision: "approve", candidate_hash: review.candidate_hash, evidence: "Checked." };
    expect(coordinatorStructuredOutput(JSON.stringify(verdict), review)).toEqual(verdict);
    expect(coordinatorPlanningResponseFormat(plan).json_schema?.name).toBe("spawn_coordinator_plan_json_v2");
    expect(coordinatorPlanningSchemaSize(decision)).toBeGreaterThan(0);
    expect(coordinatorPlanningResponseFormat(undefined)).toEqual({ type: "json_object" });
    expect(coordinatorPlanningSchemaSize("coordinator_plan_complete_v1")).toBe(0);
  });
});
