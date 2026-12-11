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

// The schema refusal must not mask the domain validator's specific
// RESEARCH_DUPLICATE_* codes at the parse boundary: a record whose only
// schema problem is a duplicate id still gets the domain's own refusal,
// in the domain's own order.
function register(record: ResearchExperimentRecord): ResearchExperimentRecord {
  record.preregistration.assignment_manifest_sha256 =
    hashResearchAssignmentManifest(record);
  record.preregistration_sha256 = hashResearchPreregistration(record.preregistration);
  return record;
}

function refusal(record: unknown): string {
  try {
    validateResearchExperimentRecord(record);
  } catch (error) {
    return (error as Error).message;
  }
  return "accepted";
}

describe("researchExperimentRecord duplicate ids at the domain boundary", () => {
  it("accepts the fixture record as-is", () => {
    expect(refusal(fixture())).toBe("accepted");
  });

  it("keeps RESEARCH_DUPLICATE_RESOURCE_ENTRY", () => {
    const record = fixture();
    record.resources.entries.push({
      ...record.resources.entries[1]!,
      economic_fact_id: "fact-generation-1-retry",
    });
    expect(refusal(record)).toBe("RESEARCH_DUPLICATE_RESOURCE_ENTRY");
  });

  it("keeps RESEARCH_DUPLICATE_ECONOMIC_FACT", () => {
    const record = fixture();
    record.resources.entries[1]!.economic_fact_id =
      record.resources.entries[0]!.economic_fact_id;
    expect(refusal(record)).toBe("RESEARCH_DUPLICATE_ECONOMIC_FACT");
  });

  it("keeps RESEARCH_DUPLICATE_ATTEMPT", () => {
    const record = fixture();
    record.attempts.push(structuredClone(record.attempts[0]!));
    expect(refusal(register(record))).toBe("RESEARCH_DUPLICATE_ATTEMPT");
  });

  it("keeps RESEARCH_DUPLICATE_ASSIGNMENT", () => {
    const record = fixture();
    record.assignments.push(structuredClone(record.assignments[0]!));
    expect(refusal(register(record))).toBe("RESEARCH_DUPLICATE_ASSIGNMENT");
  });

  it("keeps RESEARCH_DUPLICATE_ASSIGNMENT_UNIT", () => {
    const record = fixture();
    record.assignments[1]!.unit_id = record.assignments[0]!.unit_id;
    expect(refusal(register(record))).toBe("RESEARCH_DUPLICATE_ASSIGNMENT_UNIT");
  });

  it("keeps RESEARCH_DUPLICATE_ANALYSIS", () => {
    const record = fixture();
    record.analyses.push(structuredClone(record.analyses[0]!));
    expect(refusal(record)).toBe("RESEARCH_DUPLICATE_ANALYSIS");
  });

  it("still reports a duplicate beside another schema error as generic", () => {
    const record = fixture();
    record.resources.entries.push(structuredClone(record.resources.entries[0]!));
    (record as { record_status: string }).record_status = "bogus";
    expect(refusal(record)).toBe("RESEARCH_RECORD_INVALID");
  });

  it("keeps earlier domain refusals ahead of the duplicate refusal", () => {
    const record = fixture();
    record.resources.entries.push({
      ...record.resources.entries[1]!,
      economic_fact_id: "fact-generation-1-retry",
    });
    record.preregistration_sha256 = `sha256:${"0".repeat(64)}`;
    expect(refusal(record)).toBe("RESEARCH_PREREGISTRATION_CHANGED");
  });
});
