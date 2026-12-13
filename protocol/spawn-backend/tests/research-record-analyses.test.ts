import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  researchExperimentRecord,
  type ResearchExperimentRecord,
} from "../../src/api/researchExperimentSchemas";
import { validateResearchExperimentRecord } from "../src/core/research-experiment-record";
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

function refusalCode(record: ResearchExperimentRecord): string {
  try {
    validateResearchExperimentRecord(record);
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return (error as DomainError).code;
  }
  return "accepted";
}

describe("researchExperimentRecord analyses", () => {
  it("accepts the unmodified fixture record", () => {
    expect(researchExperimentRecord.safeParse(fixture()).success).toBe(true);
  });

  it.each([
    [
      "a closed record analysing no endpoint",
      (record: ResearchExperimentRecord) => {
        record.analyses = [];
      },
      "RESEARCH_ANALYSIS_COVERAGE",
    ],
    [
      "an analysis naming an endpoint outside the roster",
      (record: ResearchExperimentRecord) => {
        record.record_status = "collecting";
        record.analyses[0]!.endpoint_id = "ghost-endpoint";
      },
      "RESEARCH_ANALYSIS_ENDPOINT",
    ],
    [
      "an analysis dropping an attempt",
      (record: ResearchExperimentRecord) => {
        record.analyses[0]!.included_attempt_ids.pop();
      },
      "RESEARCH_ANALYSIS_DROPPED_ATTEMPT",
    ],
    [
      "the same attempt represented twice at full length",
      (record: ResearchExperimentRecord) => {
        // Full length and every id known, but attempt-2 is dropped in
        // favour of a second attempt-1.
        record.analyses[0]!.included_attempt_ids = [
          "attempt-1",
          "attempt-1",
          "attempt-3",
          "attempt-4",
        ];
      },
      "RESEARCH_ANALYSIS_DROPPED_ATTEMPT",
    ],
    [
      "an included attempt from an ineligible assignment",
      (record: ResearchExperimentRecord) => {
        record.assignments[0]!.eligibility = "ineligible";
      },
      "RESEARCH_INELIGIBLE_ANALYSIS",
    ],
    [
      "an included attempt outside the compared conditions",
      (record: ResearchExperimentRecord) => {
        const plan = record.preregistration;
        plan.conditions.push({
          ...plan.conditions[0]!,
          condition_id: "other-condition",
          model_ids: [...plan.conditions[0]!.model_ids],
          tool_ids: [...plan.conditions[0]!.tool_ids],
        });
        record.assignments[0]!.condition_id = "other-condition";
      },
      // Mutating the preregistration stales its hash, which the domain
      // refuses first (base precedence); schema alone still refuses.
      "RESEARCH_PREREGISTRATION_CHANGED",
    ],
    [
      "an included attempt without an observed measurement",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.measurements = [
          {
            endpoint_id: "transfer-success",
            observation: { status: "missing", reason: "Checker failed." },
          },
        ];
      },
      "RESEARCH_MISSING_MEASUREMENT_INCLUDED",
    ],
    [
      "a confirmatory analysis including a contaminated attempt",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.holdout_exposure = "contaminated";
      },
      "RESEARCH_CONFIRMATORY_HOLDOUT_INVALID",
    ],
    [
      "a decisive finding comparing only one condition",
      (record: ResearchExperimentRecord) => {
        record.analyses[0]!.included_attempt_ids = ["attempt-1", "attempt-2"];
        record.analyses[0]!.excluded_attempts = [
          { attempt_id: "attempt-3", reason: "Excluded." },
          { attempt_id: "attempt-4", reason: "Excluded." },
        ];
      },
      "RESEARCH_COMPARISON_INCOMPLETE",
    ],
    [
      "a decisive finding below the frozen sample size",
      (record: ResearchExperimentRecord) => {
        const sampling = record.preregistration.sampling;
        if (sampling.kind === "confirmatory")
          sampling.target_assignment_units = 3;
      },
      "RESEARCH_PREREGISTRATION_CHANGED",
    ],
  ] as const)("rejects %s", (_label, mutate, code) => {
    const record = fixture();
    mutate(record);
    expect(researchExperimentRecord.safeParse(record).success).toBe(false);
    expect(refusalCode(record)).toBe(code);
  });
  it("keeps base precedence for mixed defects: stale hash and manifest win", () => {
    const staleHash = fixture();
    staleHash.analyses = [];
    staleHash.preregistration_sha256 = `sha256:${"0".repeat(64)}`;
    expect(refusalCode(staleHash)).toBe("RESEARCH_PREREGISTRATION_CHANGED");
    const staleManifest = fixture();
    staleManifest.analyses = [];
    staleManifest.assignments[0]!.unit_id = "unit-elsewhere";
    expect(refusalCode(staleManifest)).toBe(
      "RESEARCH_ASSIGNMENT_MANIFEST_CHANGED",
    );
  });

  it("rejects an included attempt whose assignment does not exist", () => {
    const record = fixture();
    record.attempts[0]!.assignment_id = "ghost-assignment";
    expect(researchExperimentRecord.safeParse(record).success).toBe(false);
    // The ghost assignment also stales the manifest, refused first.
    expect(refusalCode(record)).toBe("RESEARCH_ASSIGNMENT_MANIFEST_CHANGED");
  });
});
