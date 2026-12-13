import { describe, expect, it } from "vitest";
import { researchAccessSchema } from "../src/trading/trusted-research-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const access = (overrides: Record<string, unknown> = {}) => ({
  job_id: "job-1", dataset_id: "dataset-1", dataset_hash: HASH,
  registration_hash: HASH, allocation_id: HASH,
  phase: "registered" as const, fit_hash: null, final_claim_hash: null,
  ...overrides,
});

describe("research access phase consistency", () => {
  it("keeps each phase with the hashes it has earned", () => {
    for (const value of [
      access(),
      access({ phase: "training" }),
      access({ phase: "fit_frozen", fit_hash: HASH }),
      access({ phase: "calibration", fit_hash: HASH }),
      access({ phase: "final_claimed", fit_hash: HASH, final_claim_hash: HASH }),
      access({ phase: "complete", fit_hash: HASH, final_claim_hash: HASH }),
      access({ phase: "failed" }),
      access({ phase: "stale", fit_hash: HASH, final_claim_hash: HASH }),
    ]) expect(researchAccessSchema.safeParse(value).success).toBe(true);
  });

  it("refuses hashes from a stage the job has not reached", () => {
    expect(researchAccessSchema.safeParse(access({ fit_hash: HASH })).success).toBe(false);
    expect(researchAccessSchema.safeParse(access({
      phase: "training", final_claim_hash: HASH,
    })).success).toBe(false);
    expect(researchAccessSchema.safeParse(access({
      phase: "calibration", fit_hash: HASH, final_claim_hash: HASH,
    })).success).toBe(false);
  });

  it("refuses a later phase missing its hashes", () => {
    expect(researchAccessSchema.safeParse(access({ phase: "fit_frozen" })).success).toBe(false);
    expect(researchAccessSchema.safeParse(access({
      phase: "final_claimed", fit_hash: HASH,
    })).success).toBe(false);
    expect(researchAccessSchema.safeParse(access({
      phase: "complete", final_claim_hash: HASH,
    })).success).toBe(false);
    expect(researchAccessSchema.safeParse(access({
      phase: "failed", final_claim_hash: HASH,
    })).success).toBe(false);
  });
});
