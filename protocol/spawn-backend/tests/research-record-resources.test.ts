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

describe("researchExperimentRecord resource accounting", () => {
  it("accepts the unmodified fixture record", () => {
    expect(researchExperimentRecord.safeParse(fixture()).success).toBe(true);
  });

  it.each([
    [
      "an entry naming an attempt outside the record",
      (record: ResearchExperimentRecord) => {
        record.resources.entries[1]!.attempt_id = "ghost-attempt";
      },
      "RESEARCH_RESOURCE_ATTEMPT",
    ],
    [
      "inherited knowledge cost without a knowledge artifact",
      (record: ResearchExperimentRecord) => {
        record.resources.entries[0]!.knowledge_artifact = null;
      },
      "RESEARCH_INHERITED_COST_BINDING",
    ],
    [
      "inherited knowledge cost bound to an attempt as well as an artifact",
      (record: ResearchExperimentRecord) => {
        record.resources.entries[0]!.attempt_id = "attempt-1";
      },
      "RESEARCH_INHERITED_COST_BINDING",
    ],
    [
      "a subsidy annotation that also carries usage",
      (record: ResearchExperimentRecord) => {
        record.resources.entries[1]!.money = {
          kind: "subsidy",
          micro_usd: "100",
          evidence: {
            ref: "subsidy-evidence",
            sha256: `sha256:${"a".repeat(64)}`,
            version: "synthetic-v1",
          },
        };
      },
      "RESEARCH_TRANSFER_DUPLICATES_USAGE",
    ],
    [
      "a transfer annotation that also carries usage",
      (record: ResearchExperimentRecord) => {
        record.resources.entries[1]!.money = {
          kind: "internal_transfer",
          micro_usd: "100",
          evidence: {
            ref: "transfer-evidence",
            sha256: `sha256:${"a".repeat(64)}`,
            version: "synthetic-v1",
          },
        };
      },
      "RESEARCH_TRANSFER_DUPLICATES_USAGE",
    ],
    [
      "human effort without human_ms usage",
      (record: ResearchExperimentRecord) => {
        const human = record.resources.entries.find(
          (entry) => entry.category === "human",
        )!;
        human.usage = [{ unit: "requests", amount: "1" }];
      },
      "RESEARCH_HUMAN_EFFORT_MISSING",
    ],
    [
      "recorded coverage with no recorded entry",
      (record: ResearchExperimentRecord) => {
        record.resources.coverage.find(
          (item) => item.category === "proof",
        )!.status = "recorded";
      },
      "RESEARCH_RECORDED_RESOURCE_MISSING",
    ],
    [
      "not-applicable coverage beside entries",
      (record: ResearchExperimentRecord) => {
        record.resources.coverage.find(
          (item) => item.category === "generation",
        )!.status = "not_applicable";
      },
      "RESEARCH_RESOURCE_NOT_APPLICABLE",
    ],
    [
      "real provider evidence with generation cost not applicable",
      (record: ResearchExperimentRecord) => {
        record.evidence_mode = "observed";
        for (const attempt of record.attempts)
          attempt.evidence_classes = ["real_provider"];
        record.resources.entries = record.resources.entries.filter(
          (entry) => entry.category !== "generation",
        );
        record.resources.coverage.find(
          (item) => item.category === "generation",
        )!.status = "not_applicable";
      },
      "RESEARCH_PROVIDER_COST_UNACCOUNTED",
    ],
  ] as const)("rejects %s", (_label, mutate, code) => {
    const record = fixture();
    mutate(record);
    expect(researchExperimentRecord.safeParse(record).success).toBe(false);
    expect(refusalCode(record)).toBe(code);
  });
  it("keeps base precedence for mixed defects: stale hash and manifest win", () => {
    const staleHash = fixture();
    staleHash.resources.entries[1]!.attempt_id = "ghost-attempt";
    staleHash.preregistration_sha256 = `sha256:${"0".repeat(64)}`;
    expect(refusalCode(staleHash)).toBe("RESEARCH_PREREGISTRATION_CHANGED");
    const staleManifest = fixture();
    staleManifest.resources.entries[1]!.attempt_id = "ghost-attempt";
    staleManifest.assignments[0]!.unit_id = "unit-elsewhere";
    expect(refusalCode(staleManifest)).toBe(
      "RESEARCH_ASSIGNMENT_MANIFEST_CHANGED",
    );
  });
});
