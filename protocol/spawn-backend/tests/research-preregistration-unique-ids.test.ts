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
});
