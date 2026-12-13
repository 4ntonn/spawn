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
  it("rejects limitations that differ only in rendering", () => {
    // Same display-text rule as comfyGraphInspection.limitations:
    // an internal whitespace run, a tab, an embedded zero-width
    // space, a fullwidth spelling, or a decomposed accent must not
    // let the same limitation sit twice in the record.
    for (const variant of [
      "Offline  inspection only.",
      "Offline\tinspection only.",
      "Offline inspection only.\u200b",
      "\uFF2Fffline inspection only.",
      "Cafe\u0301 nodes unverified.",
    ]) {
      const record = fixture();
      const original = variant.startsWith("Cafe")
        ? "Caf\u00e9 nodes unverified."
        : "Offline inspection only.";
      record.limitations = [original, variant];
      const parsed = researchExperimentRecord.safeParse(record);
      expect(parsed.success, variant).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["limitations"]);
      }
    }
  });

  it("rejects fraction and keycap respellings of a limitation", () => {
    for (const [original, variant] of [
      ["Covers 1/2 of nodes.", "Covers \u00bd of nodes."],
      ["Step 1 only.", "Step 1\ufe0f\u20e3 only."],
    ]) {
      const record = fixture();
      record.limitations = [original, variant];
      const parsed = researchExperimentRecord.safeParse(record);
      expect(parsed.success, variant).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["limitations"]);
      }
    }
  });
});
