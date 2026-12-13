import { describe, expect, it } from "vitest";
import { researchAccessSchema } from "../src/trading/trusted-research-contracts";

const HASH = `sha256:${"a".repeat(64)}`;

function makeAccess(overrides: Record<string, unknown> = {}) {
  return {
    job_id: "job_1",
    dataset_id: "dataset_1",
    dataset_hash: HASH,
    registration_hash: HASH,
    allocation_id: HASH,
    phase: "registered",
    fit_hash: null,
    final_claim_hash: null,
    ...overrides,
  };
}

describe("research access phase and hash pairing", () => {
  it("accepts each phase with the hashes its lifecycle point carries", () => {
    expect(researchAccessSchema.safeParse(makeAccess()).success).toBe(true);
    expect(
      researchAccessSchema.safeParse(makeAccess({ phase: "training" })).success,
    ).toBe(true);
    for (const phase of ["fit_frozen", "calibration"]) {
      expect(
        researchAccessSchema.safeParse(makeAccess({ phase, fit_hash: HASH }))
          .success,
        phase,
      ).toBe(true);
    }
    for (const phase of ["final_claimed", "complete"]) {
      expect(
        researchAccessSchema.safeParse(
          makeAccess({ phase, fit_hash: HASH, final_claim_hash: HASH }),
        ).success,
        phase,
      ).toBe(true);
    }
    for (const phase of ["failed", "stale"]) {
      expect(
        researchAccessSchema.safeParse(makeAccess({ phase })).success,
        phase,
      ).toBe(true);
      expect(
        researchAccessSchema.safeParse(
          makeAccess({ phase, fit_hash: HASH, final_claim_hash: HASH }),
        ).success,
        phase,
      ).toBe(true);
    }
  });

  it("rejects phases whose hashes contradict the lifecycle point", () => {
    const bad = [
      makeAccess({ phase: "complete" }),
      makeAccess({ phase: "final_claimed", fit_hash: HASH }),
      makeAccess({ phase: "fit_frozen" }),
      makeAccess({ phase: "calibration", fit_hash: HASH, final_claim_hash: HASH }),
      makeAccess({ fit_hash: HASH }),
      makeAccess({ phase: "training", fit_hash: HASH, final_claim_hash: HASH }),
    ];
    for (const row of bad) {
      expect(researchAccessSchema.safeParse(row).success).toBe(false);
    }
  });
});
