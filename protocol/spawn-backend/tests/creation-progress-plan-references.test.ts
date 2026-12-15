import { describe, expect, it } from "vitest";
import {
  buildCreationPlan,
  creationPlanDigest,
} from "../../src/features/creation/creationPlan";
import {
  createCreationProgress,
  nextCreationStep,
} from "../../src/features/creation/creationProgress";

const draft = {
  schema_version: "spawn.creation-draft.v1",
  draft_id: "draft-1",
  revision: 1,
  agents: [{
    key: "builder",
    input: {
      name: "Builder",
      model_route_id: "route-1",
      system_instructions: "Build carefully.",
      backstory: "",
      visibility: "private",
    },
  }],
  rooms: [{
    key: "lab",
    input: {
      kind: "coding", name: "Lab", description: "", visibility: "private", brief: "",
    },
    roles: [{ role: "builder", agent_key: "builder" }],
  }],
  lineage: [],
};

describe("creation progress plan references", () => {
  it("accepts the builder's agent, room, role order", () => {
    const plan = buildCreationPlan(draft, "owner-project");
    expect(plan.steps.map((step) => step.kind)).toEqual(["agent", "room", "role"]);
    expect(nextCreationStep(plan, createCreationProgress(plan))?.kind).toBe("agent");
  });

  it("refuses a retained plan whose role step precedes its room and agent", () => {
    const plan = buildCreationPlan(draft, "owner-project");
    const forged = structuredClone(plan);
    const roleStep = forged.steps[2];
    if (roleStep.kind !== "role") throw new Error("Expected role fixture");
    roleStep.depends_on = [];
    forged.steps = [roleStep, forged.steps[0], forged.steps[1]];
    forged.digest = creationPlanDigest(forged);
    expect(() => createCreationProgress(forged)).toThrow("CREATION_PLAN_INVALID");
  });

  it("refuses a role step naming an agent no step creates", () => {
    const plan = buildCreationPlan(draft, "owner-project");
    const forged = structuredClone(plan);
    const roleStep = forged.steps[2];
    if (roleStep.kind !== "role") throw new Error("Expected role fixture");
    roleStep.agent_key = "ghost";
    forged.digest = creationPlanDigest(forged);
    expect(() => createCreationProgress(forged)).toThrow("CREATION_PLAN_INVALID");
  });

  it("refuses a second agent step under an existing agent key", () => {
    const plan = buildCreationPlan(draft, "owner-project");
    const forged = structuredClone(plan);
    const duplicate = structuredClone(forged.steps[0]);
    duplicate.step_id = "agent:builder-2";
    forged.steps.splice(1, 0, duplicate);
    forged.digest = creationPlanDigest(forged);
    expect(() => createCreationProgress(forged)).toThrow("CREATION_PLAN_INVALID");
  });

  it("refuses a second role step for the same agent in one room", () => {
    const plan = buildCreationPlan(draft, "owner-project");
    const forged = structuredClone(plan);
    const duplicate = structuredClone(forged.steps[2]);
    if (duplicate.kind !== "role") throw new Error("Expected role fixture");
    duplicate.step_id = "role:lab:builder-2";
    forged.steps.push(duplicate);
    forged.digest = creationPlanDigest(forged);
    expect(() => createCreationProgress(forged)).toThrow("CREATION_PLAN_INVALID");
  });

  it("refuses a second non-researcher role of the same name in one room", () => {
    const plan = buildCreationPlan(draft, "owner-project");
    const forged = structuredClone(plan);
    const agent = structuredClone(forged.steps[0]);
    if (agent.kind !== "agent") throw new Error("Expected agent fixture");
    agent.step_id = "agent:reviewer";
    agent.key = "reviewer";
    const duplicate = structuredClone(forged.steps[2]);
    if (duplicate.kind !== "role") throw new Error("Expected role fixture");
    duplicate.step_id = "role:lab:builder-2";
    duplicate.agent_key = "reviewer";
    duplicate.depends_on = ["room:lab", "agent:reviewer"];
    forged.steps.splice(1, 0, agent);
    forged.steps.push(duplicate);
    forged.digest = creationPlanDigest(forged);
    expect(() => createCreationProgress(forged)).toThrow("CREATION_PLAN_INVALID");
  });
});
