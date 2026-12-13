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
  return record.preregistration;
}

describe("researchPreregistration roster references (schema alone)", () => {
  it("accepts the released synthetic fixture preregistration", () => {
    expect(researchPreregistration.safeParse(basePreregistration()).success).toBe(
      true,
    );
  });

  it("rejects a condition naming a model or tool outside the roster", () => {
    const ghostModel = basePreregistration();
    ghostModel.conditions[0].model_ids = ["ghost-model"];
    const parsedModel = researchPreregistration.safeParse(ghostModel);
    expect(parsedModel.success).toBe(false);
    if (!parsedModel.success) {
      expect(parsedModel.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["conditions", 0, "model_ids", 0],
          params: { researchCode: "RESEARCH_COMPONENT_REFERENCE" },
        }),
      );
    }
    expect(() => validateResearchPreregistration(ghostModel)).toThrow(
      "RESEARCH_COMPONENT_REFERENCE",
    );

    const ghostTool = basePreregistration();
    ghostTool.conditions[0].tool_ids = ["ghost-tool"];
    expect(researchPreregistration.safeParse(ghostTool).success).toBe(false);
    expect(() => validateResearchPreregistration(ghostTool)).toThrow(
      "RESEARCH_COMPONENT_REFERENCE",
    );
  });

  it("rejects a control naming a condition outside the roster", () => {
    const plan = basePreregistration();
    const included = plan.controls.find(
      (control: { disposition: string }) => control.disposition === "included",
    );
    included.condition_ids = ["ghost-condition"];
    const parsed = researchPreregistration.safeParse(plan);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toContainEqual(
        expect.objectContaining({
          params: { researchCode: "RESEARCH_CONTROL_REFERENCE" },
        }),
      );
    }
    expect(() => validateResearchPreregistration(plan)).toThrow(
      "RESEARCH_CONTROL_REFERENCE",
    );
  });

  it("rejects a control whose disposition disagrees with its condition list", () => {
    const includedEmpty = basePreregistration();
    includedEmpty.controls.find(
      (control: { disposition: string }) => control.disposition === "included",
    ).condition_ids = [];
    expect(researchPreregistration.safeParse(includedEmpty).success).toBe(false);
    expect(() => validateResearchPreregistration(includedEmpty)).toThrow(
      "RESEARCH_CONTROL_DISPOSITION",
    );

    const notApplicableNamed = basePreregistration();
    notApplicableNamed.controls.find(
      (control: { disposition: string }) =>
        control.disposition === "not_applicable",
    ).condition_ids = [notApplicableNamed.conditions[0].condition_id];
    expect(researchPreregistration.safeParse(notApplicableNamed).success).toBe(
      false,
    );
    expect(() => validateResearchPreregistration(notApplicableNamed)).toThrow(
      "RESEARCH_CONTROL_DISPOSITION",
    );
  });
});

describe("researchPreregistration precedence with tagged refusals", () => {
  it("keeps domain order: coverage before component reference", () => {
    const plan = basePreregistration();
    plan.controls[1].control = plan.controls[0].control;
    plan.conditions[0].model_ids = ["ghost-model"];
    expect(() => validateResearchPreregistration(plan)).toThrow(
      "RESEARCH_CONTROL_COVERAGE",
    );
  });

  it("keeps parse-stage order: duplicate reference before coverage", () => {
    const plan = basePreregistration();
    plan.controls[1].control = plan.controls[0].control;
    plan.conditions[0].model_ids = ["ghost-model", "ghost-model"];
    expect(() => validateResearchPreregistration(plan)).toThrow(
      "RESEARCH_DUPLICATE_MODEL_REFERENCE",
    );
  });
});
