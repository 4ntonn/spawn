import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  researchExperimentRecord,
  type ResearchExperimentRecord,
} from "../../src/api/researchExperimentSchemas";
import { validateResearchExperimentRecord } from "../src/core/research-experiment-record";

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

describe("researchExperimentRecord analysis result invariants (schema alone)", () => {
  it("accepts the unmodified fixture record", () => {
    expect(researchExperimentRecord.safeParse(fixture()).success).toBe(true);
  });

  it("rejects not_evaluated carrying included attempts, estimate, interval uncertainty, or evidence", () => {
    const record = fixture();
    const analysis = record.analyses[0]!;
    analysis.finding = "not_evaluated";
    analysis.excluded_attempts = analysis.included_attempt_ids.map((attempt_id) => ({
      attempt_id,
      reason: "not evaluated",
    }));
    analysis.included_attempt_ids = [];
    analysis.uncertainty = { kind: "not_estimated", reason: "not evaluated" };
    analysis.evidence = null;
    // Still carries a non-null estimate
    analysis.estimate = 0.25;

    const parsed = researchExperimentRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["analyses", 0, "finding"],
          params: { researchDomainCode: "RESEARCH_UNEVALUATED_HAS_RESULT" },
        }),
      );
    }
    expect(() => validateResearchExperimentRecord(record)).toThrow(
      "RESEARCH_UNEVALUATED_HAS_RESULT",
    );
  });

  it("rejects an evaluated finding missing estimate or evidence", () => {
    const record = fixture();
    record.analyses[0]!.finding = "inconclusive";
    record.analyses[0]!.uncertainty = { kind: "not_estimated", reason: "inconclusive" };
    record.analyses[0]!.estimate = null;

    const parsed = researchExperimentRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["analyses", 0, "finding"],
          params: { researchDomainCode: "RESEARCH_RESULT_WITHOUT_OBSERVATIONS" },
        }),
      );
    }
    expect(() => validateResearchExperimentRecord(record)).toThrow(
      "RESEARCH_RESULT_WITHOUT_OBSERVATIONS",
    );
  });

  it("rejects a decisive finding without interval uncertainty", () => {
    const record = fixture();
    record.analyses[0]!.finding = "positive";
    record.analyses[0]!.uncertainty = {
      kind: "not_estimated",
      reason: "omitted",
    };

    const parsed = researchExperimentRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["analyses", 0, "uncertainty"],
          params: { researchDomainCode: "RESEARCH_DECISIVE_UNCERTAINTY_MISSING" },
        }),
      );
    }
    expect(() => validateResearchExperimentRecord(record)).toThrow(
      "RESEARCH_DECISIVE_UNCERTAINTY_MISSING",
    );
  });

  it("rejects an uncertainty interval that does not contain the point estimate", () => {
    const record = fixture();
    record.analyses[0]!.estimate = 2.0;
    record.analyses[0]!.uncertainty = {
      kind: "interval",
      lower: 0.1,
      upper: 0.5,
      level: 0.95,
    };

    const parsed = researchExperimentRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["analyses", 0, "uncertainty"],
          params: { researchDomainCode: "RESEARCH_UNCERTAINTY_INTERVAL" },
        }),
      );
    }
    expect(() => validateResearchExperimentRecord(record)).toThrow(
      "RESEARCH_UNCERTAINTY_INTERVAL",
    );
  });

  it("rejects a reversed uncertainty interval with the same typed code", () => {
    const record = fixture();
    record.analyses[0]!.estimate = 0.3;
    record.analyses[0]!.uncertainty = {
      kind: "interval",
      lower: 0.5,
      upper: 0.1,
      level: 0.95,
    };

    const parsed = researchExperimentRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toContainEqual(
        expect.objectContaining({
          params: { researchDomainCode: "RESEARCH_UNCERTAINTY_INTERVAL" },
        }),
      );
    }
    expect(() => validateResearchExperimentRecord(record)).toThrow(
      "RESEARCH_UNCERTAINTY_INTERVAL",
    );
  });
});
