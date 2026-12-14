import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { researchPreregistration } from "../../src/api/researchExperimentSchemas";
import { validateResearchPreregistration } from "../src/core/research-experiment-record";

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

// Zero-width space + braille blank: trim() keeps both, so trim().min(1)
// accepted them even though they render as nothing.
const BLANK = "\u200b\u2800";

describe("researchPreregistration visible text", () => {
  it("accepts the released synthetic fixture preregistration", () => {
    expect(
      researchPreregistration.safeParse(basePreregistration()).success,
    ).toBe(true);
  });

  it("rejects a blank-rendering question", () => {
    const plan = basePreregistration();
    expect(
      researchPreregistration.safeParse({ ...plan, question: BLANK }).success,
    ).toBe(false);
    expect(() =>
      validateResearchPreregistration({ ...plan, question: BLANK }),
    ).toThrow();
  });

  it("rejects blank-rendering component provider and name", () => {
    const plan = basePreregistration();
    const model = plan.models[0]!;
    expect(
      researchPreregistration.safeParse({
        ...plan,
        models: [{ ...model, provider: BLANK }, ...plan.models.slice(1)],
      }).success,
    ).toBe(false);
    expect(
      researchPreregistration.safeParse({
        ...plan,
        models: [{ ...model, name: BLANK }, ...plan.models.slice(1)],
      }).success,
    ).toBe(false);
  });

  it("rejects a blank-rendering artifact version", () => {
    const plan = basePreregistration();
    expect(
      researchPreregistration.safeParse({
        ...plan,
        analysis_plan: { ...plan.analysis_plan, version: BLANK },
      }).success,
    ).toBe(false);
  });

  it("rejects blank-rendering endpoint metric and unit", () => {
    const plan = basePreregistration();
    const endpoint = plan.endpoints[0]!;
    expect(
      researchPreregistration.safeParse({
        ...plan,
        endpoints: [{ ...endpoint, metric: BLANK }, ...plan.endpoints.slice(1)],
      }).success,
    ).toBe(false);
    expect(
      researchPreregistration.safeParse({
        ...plan,
        endpoints: [{ ...endpoint, unit: BLANK }, ...plan.endpoints.slice(1)],
      }).success,
    ).toBe(false);
  });

  it("keeps visible text with an internal joiner", () => {
    const plan = basePreregistration();
    const question = "گزارش پژوهش‌گران";
    const parsed = researchPreregistration.safeParse({ ...plan, question });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.question).toBe(question);
  });
});
