import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  researchPreregistration,
  type ResearchExperimentRecord,
  type ResearchPreregistration,
} from "../../src/api/researchExperimentSchemas";
import { DomainError } from "../src/common";
import {
  validateResearchExperimentRecord,
  validateResearchPreregistration,
} from "../src/core/research-experiment-record";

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

// The domain validator refuses a preregistration whose condition/control
// references dangle, whose control disposition contradicts its condition
// list, whose "matched" components differ across conditions, whose
// assignment/analysis units disagree (or share interference at room
// level), whose heldout tasks overlap practice material, or whose phase,
// sampling lock and heldout roster contradict each other. A record parsed
// through the schema alone must not accept any of those either.
const violations: [
  string,
  (plan: ResearchPreregistration) => void,
  string,
][] = [
  [
    "condition naming a model outside the roster",
    (plan) => {
      plan.conditions[0]!.model_ids = ["no-such-model"];
    },
    "RESEARCH_COMPONENT_REFERENCE",
  ],
  [
    "condition naming a tool outside the roster",
    (plan) => {
      plan.conditions[0]!.tool_ids = ["no-such-tool"];
    },
    "RESEARCH_COMPONENT_REFERENCE",
  ],
  [
    "control naming a condition outside the roster",
    (plan) => {
      plan.controls[5]!.condition_ids = ["no-such-condition"];
    },
    "RESEARCH_CONTROL_REFERENCE",
  ],
  [
    "included control with no conditions",
    (plan) => {
      plan.controls[5]!.condition_ids = [];
    },
    "RESEARCH_CONTROL_DISPOSITION",
  ],
  [
    "not_applicable control carrying conditions",
    (plan) => {
      plan.controls[0]!.condition_ids = ["retrieval"];
    },
    "RESEARCH_CONTROL_DISPOSITION",
  ],
  [
    "matched model_versions with different models per condition",
    (plan) => {
      plan.models.push({ ...plan.models[0]!, id: "other-model" });
      plan.conditions[1]!.model_ids = ["other-model"];
    },
    "RESEARCH_MATCHED_COMPONENTS_DIFFER",
  ],
  [
    "assignment unit differing from analysis unit",
    (plan) => {
      plan.assignment.analysis_unit = "room";
    },
    "RESEARCH_ANALYSIS_UNIT_MISMATCH",
  ],
  [
    "sharing interference assigned at room level",
    (plan) => {
      plan.assignment.unit = "room";
      plan.assignment.analysis_unit = "room";
    },
    "RESEARCH_SHARING_REQUIRES_CLUSTER",
  ],
  [
    "heldout task reusing practice material",
    (plan) => {
      plan.tasks[1]!.split = "practice";
      plan.tasks[1]!.artifact.sha256 = plan.tasks[0]!.artifact.sha256;
    },
    "RESEARCH_HOLDOUT_OVERLAP",
  ],
  [
    "phase differing from sampling kind",
    (plan) => {
      plan.phase = "pilot";
    },
    "RESEARCH_PHASE_SAMPLING_MISMATCH",
  ],
  [
    "confirmatory sample size locked after registration",
    (plan) => {
      if (plan.sampling.kind === "confirmatory")
        plan.sampling.locked_at = "2026-11-24T00:00:00.000Z";
    },
    "RESEARCH_SAMPLE_SIZE_NOT_FROZEN",
  ],
  [
    "duplicated control hiding another control",
    (plan) => {
      plan.controls[1]!.control = plan.controls[0]!.control;
    },
    "RESEARCH_CONTROL_COVERAGE",
  ],
  [
    "duplicated matching dimension hiding another dimension",
    (plan) => {
      plan.matching[1]!.dimension = plan.matching[0]!.dimension;
    },
    "RESEARCH_MATCHING_COVERAGE",
  ],
  [
    "confirmatory plan with no heldout task",
    (plan) => {
      for (const task of plan.tasks) task.split = "practice";
    },
    "RESEARCH_HOLDOUT_REQUIRED",
  ],
];

function refusalCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return (error as DomainError).code;
  }
  return "accepted";
}

describe("researchPreregistration domain invariants (schema alone)", () => {
  it("accepts the unmodified fixture preregistration", () => {
    expect(
      researchPreregistration.safeParse(fixture().preregistration).success,
    ).toBe(true);
  });

  for (const [name, mutate] of violations) {
    it(`rejects ${name}`, () => {
      const plan = fixture().preregistration;
      mutate(plan);
      expect(researchPreregistration.safeParse(plan).success).toBe(false);
    });
  }
});

describe("validateResearchPreregistration domain invariants (boundary)", () => {
  for (const [name, mutate, code] of violations) {
    it(`preserves ${code} for ${name}`, () => {
      const plan = fixture().preregistration;
      mutate(plan);
      expect(refusalCode(() => validateResearchPreregistration(plan))).toBe(
        code,
      );
    });
  }

  it("preserves the preregistration code through record validation", () => {
    const record = fixture();
    record.preregistration.conditions[0]!.model_ids = ["no-such-model"];
    expect(refusalCode(() => validateResearchExperimentRecord(record))).toBe(
      "RESEARCH_COMPONENT_REFERENCE",
    );
  });

  it("preserves the control coverage code through record validation", () => {
    const record = fixture();
    record.preregistration.controls[1]!.control =
      record.preregistration.controls[0]!.control;
    expect(refusalCode(() => validateResearchExperimentRecord(record))).toBe(
      "RESEARCH_CONTROL_COVERAGE",
    );
  });

  it("keeps duplicate-reference precedence over cross-field invariants", () => {
    const plan = fixture().preregistration;
    plan.conditions[0]!.model_ids = [
      plan.conditions[0]!.model_ids[0]!,
      plan.conditions[0]!.model_ids[0]!,
    ];
    plan.controls[5]!.condition_ids = ["no-such-condition"];
    expect(refusalCode(() => validateResearchPreregistration(plan))).toBe(
      "RESEARCH_DUPLICATE_MODEL_REFERENCE",
    );
  });

  it("keeps endpoint-comparison precedence over cross-field invariants", () => {
    const plan = fixture().preregistration;
    plan.endpoints[0]!.treatment_condition_id =
      plan.endpoints[0]!.control_condition_id;
    plan.controls[5]!.condition_ids = ["no-such-condition"];
    expect(refusalCode(() => validateResearchPreregistration(plan))).toBe(
      "RESEARCH_ENDPOINT_COMPARISON",
    );
  });

  it("still reports RESEARCH_PREREGISTRATION_INVALID for malformed plans", () => {
    const plan = fixture().preregistration;
    plan.conditions[0]!.model_ids = ["no-such-model"];
    (plan as { registered_at: string }).registered_at = "not-a-timestamp";
    expect(refusalCode(() => validateResearchPreregistration(plan))).toBe(
      "RESEARCH_PREREGISTRATION_INVALID",
    );
  });
});
