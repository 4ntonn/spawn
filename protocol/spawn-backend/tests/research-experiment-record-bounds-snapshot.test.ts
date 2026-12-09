import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  RESEARCH_EXPERIMENT_LIMITS,
  researchExperimentRecord,
  type ResearchExperimentRecord,
} from "../../src/api/researchExperimentSchemas";
import { DomainError } from "../src/common";
import {
  hashResearchAssignmentManifest,
  hashResearchPreregistration,
  summarizeResearchExperiment,
  validateResearchExperimentRecord,
} from "../src/core/research-experiment-record";

function fixture(name = "negative"): ResearchExperimentRecord {
  return researchExperimentRecord.parse(
    JSON.parse(
      readFileSync(
        new URL(`./fixtures/research-experiment.${name}.synthetic.v1.json`, import.meta.url),
        "utf8",
      ),
    ),
  );
}

function makeSchemaValidOversizedRecord(): ResearchExperimentRecord {
  const record = fixture();
  const baseAttempt = record.attempts[0]!;
  const baseAssignment = record.assignments[0]!;
  const longReason = "r".repeat(1950);
  const assignments = [...record.assignments];
  const attempts = [...record.attempts];
  const extraExcluded: Array<{ attempt_id: string; reason: string }> = [];
  for (let i = 0; i < 450; i++) {
    const attemptId = `att_pad_${i}`;
    const assignmentId = `asg_pad_${i}`;
    assignments.push({
      ...baseAssignment,
      assignment_id: assignmentId,
      unit_id: `unit_pad_${i}`,
      lineage_id: `lin_pad_${i}`,
      attempt_ids: [attemptId],
    });
    attempts.push({
      ...baseAttempt,
      attempt_id: attemptId,
      assignment_id: assignmentId,
    });
    extraExcluded.push({ attempt_id: attemptId, reason: longReason });
  }
  record.assignments = assignments;
  record.attempts = attempts;
  for (const analysis of record.analyses) {
    analysis.excluded_attempts = [...analysis.excluded_attempts, ...extraExcluded];
  }
  record.preregistration.assignment_manifest_sha256 = hashResearchAssignmentManifest(record);
  record.preregistration_sha256 = hashResearchPreregistration(record.preregistration);
  expect(new TextEncoder().encode(JSON.stringify(record)).length).toBeGreaterThan(
    RESEARCH_EXPERIMENT_LIMITS.recordBytes,
  );
  return record;
}

describe("research-experiment-record byte-bound and options snapshot guards", () => {
  it("rejects schema-valid oversized records even when toJSON() shrinks the serialized representation", () => {
    const oversized = makeSchemaValidOversizedRecord();
    // Non-enumerable toJSON makes bounded()'s JSON.stringify see "{}" while Zod parses the >1 MiB record.
    Object.defineProperty(oversized, "toJSON", {
      value: () => ({}),
      enumerable: false,
      configurable: true,
    });

    let caught: unknown;
    try {
      validateResearchExperimentRecord(oversized);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("RESEARCH_RECORD_TOO_LARGE");
    expect((caught as DomainError).status).toBe(413);
  });

  it("rejects oversized records when an alternating getter expands between bounded() and safeParse()", () => {
    const small = fixture();
    const oversized = makeSchemaValidOversizedRecord();
    let reads = 0;
    const alternating = { ...oversized };
    delete (alternating as Record<string, unknown>).analyses;
    Object.defineProperty(alternating, "analyses", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? small.analyses : oversized.analyses;
      },
    });
    // Ensure first JSON.stringify pass is under the limit while the second pass (Zod) exceeds it.
    expect(
      new TextEncoder().encode(
        JSON.stringify({ ...oversized, analyses: small.analyses }),
      ).length,
    ).toBeLessThanOrEqual(RESEARCH_EXPERIMENT_LIMITS.recordBytes);

    let caught: unknown;
    try {
      validateResearchExperimentRecord(alternating);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("RESEARCH_RECORD_TOO_LARGE");
    expect((caught as DomainError).status).toBe(413);
  });

  it("captures expectedPreregistrationHash once so summarizeResearchExperiment cannot report matched_expected without checking", () => {
    const record = fixture();
    let reads = 0;
    const alternatingOptions = {
      get expectedPreregistrationHash() {
        reads += 1;
        return reads === 1 ? undefined : `sha256:${"0".repeat(64)}`;
      },
    };

    const summary = summarizeResearchExperiment(record, alternatingOptions);
    expect(reads).toBe(1);
    expect(summary.preregistration_binding).toBe("self_consistent_only");
  });

  it("normalizes null or non-object options to DomainError RESEARCH_RECORD_INVALID instead of throwing TypeError", () => {
    const record = fixture();
    for (const badOptions of [null, "bad", 42]) {
      for (const fn of [
        () => validateResearchExperimentRecord(record, badOptions as never),
        () => summarizeResearchExperiment(record, badOptions as never),
      ]) {
        let caught: unknown;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect((caught as DomainError).code).toBe("RESEARCH_RECORD_INVALID");
        expect((caught as DomainError).status).toBe(422);
      }
    }
  });
});
