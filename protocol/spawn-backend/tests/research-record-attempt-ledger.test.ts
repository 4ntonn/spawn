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

describe("researchExperimentRecord attempt ledger", () => {
  it("accepts the unmodified fixture record", () => {
    expect(researchExperimentRecord.safeParse(fixture()).success).toBe(true);
  });

  it.each([
    [
      "recorded before registration",
      (record: ResearchExperimentRecord) => {
        record.recorded_at = "2026-11-22T00:00:00.000Z";
      },
      "RESEARCH_RECORD_BEFORE_REGISTRATION",
    ],
    [
      "an assigned attempt missing from the ledger",
      (record: ResearchExperimentRecord) => {
        record.assignments[0]!.attempt_ids.push("attempt-9");
      },
      // Mutating assignments stales the manifest, which the domain
      // refuses first (base precedence); schema alone still refuses.
      "RESEARCH_ASSIGNMENT_MANIFEST_CHANGED",
    ],
    [
      "an assignment naming a condition outside the roster",
      (record: ResearchExperimentRecord) => {
        record.assignments[0]!.condition_id = "ghost-condition";
      },
      "RESEARCH_ASSIGNMENT_MANIFEST_CHANGED",
    ],
    [
      "an attempt naming an assignment that does not list it",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.assignment_id = "ghost-assignment";
      },
      "RESEARCH_ASSIGNMENT_MANIFEST_CHANGED",
    ],
    [
      "an attempt naming a task outside the roster",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.task_id = "ghost-task";
      },
      "RESEARCH_ASSIGNMENT_MANIFEST_CHANGED",
    ],
    [
      "measurements that do not cover every endpoint",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.measurements = [];
      },
      "RESEARCH_MEASUREMENT_COVERAGE",
    ],
    [
      "evidence classes contradicting the evidence mode",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.evidence_classes = ["real_provider"];
      },
      "RESEARCH_EVIDENCE_MODE_MISMATCH",
    ],
    [
      "an observed measurement on an unknown attempt",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.status = "unknown";
      },
      "RESEARCH_UNKNOWN_IS_NOT_OBSERVED",
    ],
    [
      "a terminal attempt without evidence",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.evidence = [];
      },
      "RESEARCH_TERMINAL_EVIDENCE_MISSING",
    ],
    [
      "a planned attempt in a closed record",
      (record: ResearchExperimentRecord) => {
        const attempt = record.attempts[0]!;
        attempt.status = "planned";
        attempt.started_at = null;
        attempt.ended_at = null;
        attempt.measurements = [
          {
            endpoint_id: "transfer-success",
            observation: { status: "missing", reason: "Not run." },
          },
        ];
      },
      "RESEARCH_CLOSED_WITH_PLANNED_ATTEMPTS",
    ],
    [
      "an attempt starting before registration",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.started_at = "2026-11-22T23:30:00.000Z";
        record.attempts[0]!.ended_at = "2026-11-23T00:30:00.000Z";
      },
      "RESEARCH_ATTEMPT_OUTSIDE_REGISTRATION",
    ],
    [
      "an attempt ending after the record was recorded",
      (record: ResearchExperimentRecord) => {
        record.attempts[0]!.ended_at = "2026-11-23T03:00:00.000Z";
      },
      "RESEARCH_ATTEMPT_TIME_ORDER",
    ],
  ] as const)("rejects %s", (_label, mutate, code) => {
    const record = fixture();
    mutate(record);
    expect(researchExperimentRecord.safeParse(record).success).toBe(false);
    expect(refusalCode(record)).toBe(code);
  });

  it("rejects a same-length measurement list duplicating one endpoint", () => {
    // Two endpoints, two measurements, every id known -- but both name
    // the first endpoint, so the second is unmeasured. Length plus
    // known-ids alone would accept this. Schema-only assertion: adding
    // an endpoint changes the preregistration hash, which the domain
    // validator refuses before it reaches measurement coverage.
    const record = fixture();
    const endpoint = record.preregistration.endpoints[0]!;
    record.preregistration.endpoints.push({
      ...endpoint,
      endpoint_id: "second-endpoint",
    });
    record.analyses.push({
      ...record.analyses[0]!,
      endpoint_id: "second-endpoint",
      included_attempt_ids: [...record.analyses[0]!.included_attempt_ids],
      excluded_attempts: [],
    });
    record.attempts[0]!.measurements = [
      { ...record.attempts[0]!.measurements[0]! },
      { ...record.attempts[0]!.measurements[0]! },
    ];
    expect(researchExperimentRecord.safeParse(record).success).toBe(false);
  });
  it("keeps base precedence for mixed defects: stale hash and manifest win", () => {
    const staleHash = fixture();
    staleHash.recorded_at = "2026-11-22T00:00:00.000Z";
    staleHash.preregistration_sha256 = `sha256:${"0".repeat(64)}`;
    expect(refusalCode(staleHash)).toBe("RESEARCH_PREREGISTRATION_CHANGED");
    const staleManifest = fixture();
    staleManifest.recorded_at = "2026-11-22T00:00:00.000Z";
    staleManifest.assignments[0]!.unit_id = "unit-elsewhere";
    expect(refusalCode(staleManifest)).toBe(
      "RESEARCH_ASSIGNMENT_MANIFEST_CHANGED",
    );
  });
});
