import { describe, expect, it } from "vitest";
import { planSchema } from "../src/core/coordinator-contract";

const specialist = (key: string, role: "builder" | "reviewer") => ({
  key,
  name: key,
  instructions: `Work as ${key}.`,
  role,
});
const plan = () => ({
  summary: "Build then review.",
  specialists: [specialist("builder_1", "builder"), specialist("reviewer_1", "reviewer")],
  steps: [
    { step_id: "step_1", brief: "Build it.", specialist_key: "builder_1", depends_on: [] as string[] },
    { step_id: "step_2", brief: "Review it.", specialist_key: "reviewer_1", depends_on: ["step_1"] },
  ],
});

describe("coordinator plan references", () => {
  it("accepts a plan referencing its own specialists and steps", () => {
    expect(planSchema.safeParse(plan()).success).toBe(true);
  });

  it("refuses repeated, reserved, dangling, unused and cyclic references", () => {
    const dupSpecialist = plan();
    dupSpecialist.specialists.push(specialist("builder_1", "builder"));
    expect(planSchema.safeParse(dupSpecialist).success).toBe(false);
    const dupStep = plan();
    dupStep.steps[1]!.step_id = "step_1";
    expect(planSchema.safeParse(dupStep).success).toBe(false);
    const reserved = plan();
    reserved.steps[0]!.step_id = "planning";
    reserved.steps[1]!.depends_on = ["planning"];
    expect(planSchema.safeParse(reserved).success).toBe(false);
    const danglingSpecialist = plan();
    danglingSpecialist.steps[0]!.specialist_key = "ghost_1";
    expect(planSchema.safeParse(danglingSpecialist).success).toBe(false);
    const unused = plan();
    unused.steps[1]!.specialist_key = "builder_1";
    expect(planSchema.safeParse(unused).success).toBe(false);
    const danglingDep = plan();
    danglingDep.steps[1]!.depends_on = ["step_9"];
    expect(planSchema.safeParse(danglingDep).success).toBe(false);
    const dupDep = plan();
    dupDep.steps[1]!.depends_on = ["step_1", "step_1"];
    expect(planSchema.safeParse(dupDep).success).toBe(false);
    const cyclic = plan();
    cyclic.steps[0]!.depends_on = ["step_2"];
    expect(planSchema.safeParse(cyclic).success).toBe(false);
  });
});
