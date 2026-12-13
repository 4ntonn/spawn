import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  researchExperimentRecord,
  type ResearchExperimentRecord,
} from "../../src/api/researchExperimentSchemas";
import { DomainError } from "../src/common";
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

function refusalCode(record: ResearchExperimentRecord): string {
  try {
    validateResearchExperimentRecord(record);
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return (error as DomainError).code;
  }
  return "accepted";
}

// The domain validator refuses a repeated evidence class on one attempt
// (RESEARCH_DUPLICATE_EVIDENCE_CLASS) and a repeated usage unit on one
// resource entry (RESEARCH_DUPLICATE_USAGE_UNIT); a record parsed through
// the schema alone must not accept either, or one attempt/entry can list
// the same class/unit twice and readers using find() silently drop the
// second entry.
describe("researchExperimentRecord duplicate evidence classes and usage units", () => {
  it("accepts the fixture record as-is", () => {
    expect(researchExperimentRecord.safeParse(fixture()).success).toBe(true);
  });

  it("rejects a duplicate evidence class on an attempt", () => {
    const record = fixture();
    record.attempts[0]!.evidence_classes.push(
      record.attempts[0]!.evidence_classes[0]!,
    );
    const parsed = researchExperimentRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path)).toContainEqual([
        "attempts",
        0,
        "evidence_classes",
        1,
      ]);
    }
    expect(refusalCode(record)).toBe("RESEARCH_DUPLICATE_EVIDENCE_CLASS");
  });

  it("rejects a duplicate usage unit on a resource entry", () => {
    const record = fixture();
    record.resources.entries[0]!.usage.push({
      ...record.resources.entries[0]!.usage[0]!,
    });
    const parsed = researchExperimentRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path)).toContainEqual([
        "resources",
        "entries",
        0,
        "usage",
        1,
        "unit",
      ]);
    }
    expect(refusalCode(record)).toBe("RESEARCH_DUPLICATE_USAGE_UNIT");
  });
});
