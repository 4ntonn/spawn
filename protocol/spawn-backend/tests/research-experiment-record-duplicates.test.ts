import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  researchExperimentRecord,
  type ResearchExperimentRecord,
} from "../../src/api/researchExperimentSchemas";

function fixture(): ResearchExperimentRecord {
  return JSON.parse(readFileSync(
    new URL("./fixtures/research-experiment.negative.synthetic.v1.json", import.meta.url), "utf8",
  ));
}

// The domain validator rejects duplicate record ids
// (RESEARCH_DUPLICATE_ASSIGNMENT / _ASSIGNMENT_UNIT / _ATTEMPT /
// _RESOURCE_ENTRY / _ECONOMIC_FACT / _ANALYSIS); a record parsed through
// the schema alone must not accept them either, or one ledger fact can be
// double-counted under a single identity.
const duplicates: [string, (record: ResearchExperimentRecord) => void, (string | number)[]][] = [
  ["assignment_id", (record) => {
    record.assignments.push(structuredClone(record.assignments[0]!));
  }, ["assignments", 2, "assignment_id"]],
  ["unit_id", (record) => {
    record.assignments[1]!.unit_id = record.assignments[0]!.unit_id;
  }, ["assignments", 1, "unit_id"]],
  ["attempt_id", (record) => {
    record.attempts.push(structuredClone(record.attempts[0]!));
  }, ["attempts", 4, "attempt_id"]],
  ["entry_id", (record) => {
    record.resources.entries.push(structuredClone(record.resources.entries[0]!));
  }, ["resources", "entries", 10, "entry_id"]],
  ["economic_fact_id", (record) => {
    record.resources.entries[1]!.economic_fact_id =
      record.resources.entries[0]!.economic_fact_id;
  }, ["resources", "entries", 1, "economic_fact_id"]],
  ["analysis endpoint_id", (record) => {
    record.analyses.push(structuredClone(record.analyses[0]!));
  }, ["analyses", 1, "endpoint_id"]],
];

describe("researchExperimentRecord duplicate ids", () => {
  it("accepts the fixture record as-is", () => {
    expect(researchExperimentRecord.safeParse(fixture()).success).toBe(true);
  });

  for (const [name, duplicate, path] of duplicates) {
    it(`rejects a duplicate ${name}`, () => {
      const record = fixture();
      duplicate(record);
      const parsed = researchExperimentRecord.safeParse(record);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.map((issue) => issue.path)).toContainEqual(path);
      }
    });
  }
});
