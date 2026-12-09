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

describe("researchExperimentRecord.limitations uniqueness", () => {
  it("accepts distinct limitations", () => {
    const record = fixture();
    record.limitations = ["Offline inspection only.", "Custom nodes unverified."];
    expect(researchExperimentRecord.safeParse(record).success).toBe(true);
  });

  it("rejects duplicate limitations", () => {
    const record = fixture();
    record.limitations = ["Offline inspection only.", "Offline inspection only."];
    const parsed = researchExperimentRecord.safeParse(record);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.path).toEqual(["limitations"]);
    }
  });
});
