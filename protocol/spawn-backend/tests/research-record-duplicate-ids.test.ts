import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  researchExperimentRecord,
  type ResearchExperimentRecord,
} from "../../src/api/researchExperimentSchemas";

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

describe("researchExperimentRecord duplicate roster ids (schema alone)", () => {
  it("accepts the unmodified fixture record", () => {
    expect(researchExperimentRecord.safeParse(fixture()).success).toBe(true);
  });

  it("rejects a repeated assignment_id and a repeated unit_id", () => {
    const byAssignment = fixture();
    byAssignment.assignments[1]!.assignment_id =
      byAssignment.assignments[0]!.assignment_id;
    expect(researchExperimentRecord.safeParse(byAssignment).success).toBe(false);

    const byUnit = fixture();
    byUnit.assignments[1]!.unit_id = byUnit.assignments[0]!.unit_id;
    expect(researchExperimentRecord.safeParse(byUnit).success).toBe(false);
  });

  it("rejects a repeated attempt_id and an attempt assigned twice", () => {
    const byAttempt = fixture();
    byAttempt.attempts[1]!.attempt_id = byAttempt.attempts[0]!.attempt_id;
    expect(researchExperimentRecord.safeParse(byAttempt).success).toBe(false);

    const assignedTwice = fixture();
    assignedTwice.assignments[1]!.attempt_ids.push(
      assignedTwice.assignments[0]!.attempt_ids[0]!,
    );
    expect(researchExperimentRecord.safeParse(assignedTwice).success).toBe(false);
  });

  it("rejects repeated resource entry and economic fact ids", () => {
    const byEntry = fixture();
    byEntry.resources.entries[1]!.entry_id =
      byEntry.resources.entries[0]!.entry_id;
    expect(researchExperimentRecord.safeParse(byEntry).success).toBe(false);

    const byFact = fixture();
    byFact.resources.entries[1]!.economic_fact_id =
      byFact.resources.entries[0]!.economic_fact_id;
    expect(researchExperimentRecord.safeParse(byFact).success).toBe(false);
  });

  it("rejects a repeated analysis endpoint and a repeated coverage category", () => {
    const byAnalysis = fixture();
    byAnalysis.analyses.push({ ...byAnalysis.analyses[0]! });
    expect(researchExperimentRecord.safeParse(byAnalysis).success).toBe(false);

    const byCoverage = fixture();
    byCoverage.resources.coverage[1]!.category =
      byCoverage.resources.coverage[0]!.category;
    expect(researchExperimentRecord.safeParse(byCoverage).success).toBe(false);
  });
});
