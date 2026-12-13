import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  researchPreregistration,
  type ResearchExperimentRecord,
} from "../../src/api/researchExperimentSchemas";
import { validateResearchPreregistration } from "../src/core/research-experiment-record";
import { DomainError } from "../src/common";

function fixture(): ResearchExperimentRecord {
  return JSON.parse(
    readFileSync(
      new URL(
        "./fixtures/research-experiment.negative.synthetic.v1.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

function refusalCode(plan: unknown): string {
  try {
    validateResearchPreregistration(plan);
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return (error as DomainError).code;
  }
  return "accepted";
}

describe("researchPreregistration matched components and holdout overlap", () => {
  it("accepts the unmodified fixture preregistration", () => {
    const plan = fixture().preregistration;
    expect(researchPreregistration.safeParse(plan).success).toBe(true);
    expect(refusalCode(plan)).toBe("accepted");
  });

  it("rejects matched model_versions when conditions use different models", () => {
    const plan = fixture().preregistration;
    plan.models.push({ ...plan.models[0]!, id: "fixture-model-2" });
    plan.conditions[1]!.model_ids = ["fixture-model-2"];
    expect(researchPreregistration.safeParse(plan).success).toBe(false);
    expect(refusalCode(plan)).toBe("RESEARCH_MATCHED_COMPONENTS_DIFFER");
  });

  it("rejects matched tool_versions when conditions use different tools", () => {
    const plan = fixture().preregistration;
    plan.conditions[1]!.tool_ids = [];
    const parsed = researchPreregistration.safeParse(plan);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["conditions", 1, "tool_ids"] }),
        ]),
      );
    }
    expect(refusalCode(plan)).toBe("RESEARCH_MATCHED_COMPONENTS_DIFFER");
  });

  it("rejects a heldout task whose artifact is also a practice task", () => {
    const plan = fixture().preregistration;
    plan.tasks[0]!.split = "practice";
    plan.tasks[1]!.artifact.sha256 = plan.tasks[0]!.artifact.sha256;
    expect(researchPreregistration.safeParse(plan).success).toBe(false);
    expect(refusalCode(plan)).toBe("RESEARCH_HOLDOUT_OVERLAP");
  });
});

describe("researchPreregistration precedence with tagged refusals", () => {
  it("keeps domain order: coverage before matched components", () => {
    const plan = fixture().preregistration;
    plan.controls[1]!.control = plan.controls[0]!.control;
    plan.models.push({ ...plan.models[0]!, id: "fixture-model-2" });
    plan.conditions[1]!.model_ids = ["fixture-model-2"];
    expect(refusalCode(plan)).toBe("RESEARCH_CONTROL_COVERAGE");
  });

  it("keeps parse-stage order: duplicate reference before coverage", () => {
    const plan = fixture().preregistration;
    plan.controls[1]!.control = plan.controls[0]!.control;
    plan.models.push({ ...plan.models[0]!, id: "fixture-model-2" });
    plan.conditions[0]!.model_ids = [
      plan.conditions[0]!.model_ids[0]!,
      plan.conditions[0]!.model_ids[0]!,
    ];
    plan.conditions[1]!.model_ids = ["fixture-model-2"];
    expect(refusalCode(plan)).toBe("RESEARCH_DUPLICATE_MODEL_REFERENCE");
  });
});
