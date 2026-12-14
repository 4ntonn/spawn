import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { researchPreregistration } from "../../src/api/researchExperimentSchemas";

function basePreregistration() {
  const record = JSON.parse(
    readFileSync(
      new URL(
        "./fixtures/research-experiment.negative.synthetic.v1.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const parsed = researchPreregistration.safeParse(record.preregistration);
  expect(parsed.success).toBe(true);
  if (!parsed.success) throw new Error("fixture preregistration must parse");
  return parsed.data;
}

describe("schemas researchPreregistration uniqueness", () => {
  it("accepts the released synthetic fixture preregistration", () => {
    expect(researchPreregistration.safeParse(basePreregistration()).success).toBe(true);
  });

  it("rejects a duplicate model id in models", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({
      ...plan,
      models: [plan.models[0], plan.models[0]],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a duplicate tool id in tools", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({
      ...plan,
      tools: [plan.tools[0], plan.tools[0]],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a duplicate condition_id in conditions", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({
      ...plan,
      conditions: [plan.conditions[0], plan.conditions[0]],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a duplicate task_id in tasks", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({
      ...plan,
      tasks: [plan.tasks[0], plan.tasks[0]],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a duplicate endpoint_id in endpoints", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({
      ...plan,
      endpoints: [plan.endpoints[0], plan.endpoints[0]],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an analysis unit that differs from the assignment unit", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({
      ...plan,
      assignment: { ...plan.assignment, analysis_unit: "room" as const },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects sharing interference declared at room level", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({
      ...plan,
      assignment: {
        ...plan.assignment,
        unit: "room" as const,
        analysis_unit: "room" as const,
        sharing_interference: true,
      },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a phase that disagrees with the sampling kind", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({ ...plan, phase: "pilot" });
    expect(parsed.success).toBe(false);
  });

  it("rejects a confirmatory sample size locked after registration", () => {
    const plan = basePreregistration();
    if (plan.sampling.kind !== "confirmatory") throw new Error("fixture must be confirmatory");
    const parsed = researchPreregistration.safeParse({
      ...plan,
      sampling: { ...plan.sampling, locked_at: "2026-11-24T00:00:00.000Z" },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a confirmatory plan with no heldout task", () => {
    const plan = basePreregistration();
    const parsed = researchPreregistration.safeParse({
      ...plan,
      tasks: plan.tasks.map((task) => ({ ...task, split: "practice" as const })),
    });
    expect(parsed.success).toBe(false);
  });
});
