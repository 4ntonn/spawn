import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/common";
import {
  RESEARCH_EXPERIMENT_LIMITS,
  researchExperimentRecord,
  type ResearchExperimentRecord,
} from "../../../src/api/researchExperimentSchemas";
import {
  hashResearchPreregistration,
  summarizeResearchExperiment,
  validateResearchExperimentRecord,
  validateResearchPreregistration,
} from "../../src/core/research-experiment-record";

function fixture(): ResearchExperimentRecord {
  return researchExperimentRecord.parse(
    JSON.parse(
      readFileSync(
        new URL("../fixtures/research-experiment.negative.synthetic.v1.json", import.meta.url),
        "utf8",
      ),
    ),
  );
}

describe("research-experiment-record single-pass snapshot and option guards", () => {
  it("snapshots validateResearchPreregistration input once so getters cannot flip or throw between bounded() and safeParse()", () => {
    const plan = fixture().preregistration;
    let reads = 0;
    const tracked = {
      ...plan,
      get experiment_id() {
        reads++;
        return reads === 1 ? plan.experiment_id : "tampered-on-second-read";
      },
    };

    const validated = validateResearchPreregistration(tracked);
    expect(reads).toBe(1);
    expect(validated.experiment_id).toBe(plan.experiment_id);

    const hashReads = { count: 0 };
    const trackedForHash = {
      ...plan,
      get experiment_id() {
        hashReads.count++;
        return plan.experiment_id;
      },
    };
    expect(hashResearchPreregistration(trackedForHash)).toBe(hashResearchPreregistration(plan));
    expect(hashReads.count).toBe(1);
  });

  it("snapshots validateResearchExperimentRecord and summarizeResearchExperiment input once", () => {
    const record = fixture();
    let reads = 0;
    const tracked = {
      ...record,
      get limitations() {
        reads++;
        // On multi-read code, bounded(value) sees the small array while safeParse(value)
        // triggers a second read with an oversized payload.
        return reads === 1
          ? record.limitations
          : ["x".repeat(RESEARCH_EXPERIMENT_LIMITS.recordBytes)];
      },
    };

    const validated = validateResearchExperimentRecord(tracked);
    expect(reads).toBe(1);
    expect(validated.limitations).toEqual(record.limitations);

    let summaryReads = 0;
    const trackedSummary = {
      ...record,
      get recorded_at() {
        summaryReads++;
        if (summaryReads > 1) throw new Error("second read exploded");
        return record.recorded_at;
      },
    };
    const summary = summarizeResearchExperiment(trackedSummary);
    expect(summaryReads).toBe(1);
    expect(summary.experiment_id).toBe(record.preregistration.experiment_id);
  });

  it("fails closed with 422 DomainError when toJSON() hides a throwing property getter on input", () => {
    const hostile = {
      toJSON: () => ({}),
      get experiment_id(): string {
        throw new Error("getter exploded during safeParse");
      },
      get preregistration(): unknown {
        throw new Error("getter exploded during safeParse");
      },
    };

    let planError: unknown;
    try {
      validateResearchPreregistration(hostile);
    } catch (error) {
      planError = error;
    }
    expect(planError).toBeInstanceOf(DomainError);
    expect(planError).toMatchObject({
      code: "RESEARCH_PREREGISTRATION_INVALID",
      status: 422,
    });

    let recordError: unknown;
    try {
      validateResearchExperimentRecord(hostile);
    } catch (error) {
      recordError = error;
    }
    expect(recordError).toBeInstanceOf(DomainError);
    expect(recordError).toMatchObject({
      code: "RESEARCH_RECORD_INVALID",
      status: 422,
    });
  });

  it("fails closed with RESEARCH_RECORD_INVALID (422) on revoked Proxy or throwing-getter options", () => {
    const record = fixture();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const throwingOptions = {
      get expectedPreregistrationHash(): string {
        throw new Error("options getter exploded");
      },
    };

    for (const badOptions of [revoked.proxy, throwingOptions]) {
      let valError: unknown;
      try {
        validateResearchExperimentRecord(record, badOptions as never);
      } catch (error) {
        valError = error;
      }
      expect(valError).toBeInstanceOf(DomainError);
      expect(valError).toMatchObject({
        code: "RESEARCH_RECORD_INVALID",
        status: 422,
      });

      let sumError: unknown;
      try {
        summarizeResearchExperiment(record, badOptions as never);
      } catch (error) {
        sumError = error;
      }
      expect(sumError).toBeInstanceOf(DomainError);
      expect(sumError).toMatchObject({
        code: "RESEARCH_RECORD_INVALID",
        status: 422,
      });
    }
  });
});
