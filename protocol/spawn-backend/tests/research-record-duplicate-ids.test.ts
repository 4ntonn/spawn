import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  researchExperimentRecord,
  type ResearchExperimentRecord,
} from "../../src/api/researchExperimentSchemas";

import {
  hashResearchAssignmentManifest,
  hashResearchPreregistration,
  validateResearchExperimentRecord,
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

function register(record: ResearchExperimentRecord) {
  record.preregistration.assignment_manifest_sha256 = hashResearchAssignmentManifest(record);
  record.preregistration_sha256 = hashResearchPreregistration(record.preregistration);
}

function expectDuplicate(record: ResearchExperimentRecord, path: (string | number)[], code: string) {
  const result = researchExperimentRecord.safeParse(record);
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues).toContainEqual(expect.objectContaining({
      path,
      params: { researchDuplicateCode: code },
    }));
  }
  expect(() => validateResearchExperimentRecord(record)).toThrow(code);
}

describe("research record assignment and resource coverage", () => {
  it("refuses duplicate evidence classes in an attempt", () => {
    const record = fixture();
    record.attempts[0]!.evidence_classes.push(record.attempts[0]!.evidence_classes[0]!);
    expectDuplicate(record, ["attempts", 0, "evidence_classes", 1], "RESEARCH_DUPLICATE_EVIDENCE_CLASS");
  });
  it("refuses duplicate usage units in a resource entry", () => {
    const record = fixture();
    record.resources.entries[0]!.usage.push({ ...record.resources.entries[0]!.usage[0]! });
    expectDuplicate(record, ["resources", "entries", 0, "usage", 1, "unit"], "RESEARCH_DUPLICATE_USAGE_UNIT");
  });
  it("refuses duplicate lineage units after verifying the original manifest", () => {
    const record = fixture();
    record.assignments[1]!.lineage_id = record.assignments[0]!.lineage_id;
    expect(() => validateResearchExperimentRecord(record)).toThrow("RESEARCH_ASSIGNMENT_MANIFEST_CHANGED");
    register(record);
    expectDuplicate(record, ["assignments", 1, "lineage_id"], "RESEARCH_DUPLICATE_LINEAGE_UNIT");
  });

  it("allows different cohort assignments to share a lineage", () => {
    const record = fixture();
    record.preregistration.assignment.unit = "cohort";
    record.preregistration.assignment.analysis_unit = "cohort";
    record.assignments[1]!.lineage_id = record.assignments[0]!.lineage_id;
    register(record);
    expect(researchExperimentRecord.safeParse(record).success).toBe(true);
    expect(validateResearchExperimentRecord(record)).toEqual(record);
  });

  it.each([0, 1])("refuses an attempt assigned again in assignment %i", (index) => {
    const record = fixture();
    const attempts = record.assignments[index]!.attempt_ids;
    const position = attempts.length;
    attempts.push(record.assignments[0]!.attempt_ids[0]!);
    register(record);
    expectDuplicate(record, ["assignments", index, "attempt_ids", position], "RESEARCH_ATTEMPT_ASSIGNED_TWICE");
  });

  it("refuses duplicate coverage categories with the domain's coverage error", () => {
    const record = fixture();
    record.resources.coverage[1]!.category = record.resources.coverage[0]!.category;
    expectDuplicate(record, ["resources", "coverage", 1, "category"], "RESEARCH_RESOURCE_COVERAGE");
  });
});
