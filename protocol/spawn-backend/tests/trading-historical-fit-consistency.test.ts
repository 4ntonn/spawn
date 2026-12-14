import { describe, expect, it } from "vitest";
import { historicalFitSchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const sample = (achieved: number | null, atMs = 1) => ({
  at_ms: atMs, attempt_hash: HASH, achieved_base_weight_bps: achieved,
  outcome: "held" as const, reason: "HISTORICAL_NEUTRAL_HOLD",
});
const fit = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.historical-fit.v1" as const, registration_hash: HASH,
  rule: "training-post-attempt-mean-base-weight.v1" as const,
  status: "frozen" as const, reason: null, training_input_hash: HASH,
  canonical_cell_id: HASH, samples: [sample(1000), sample(2001, 2)],
  target_weight_bps: 1500,
  scope: "static-training-average-not-dynamic-matching" as const,
  fit_hash: HASH, ...overrides,
});

describe("historical fit status consistency", () => {
  it("keeps a kernel-shaped frozen fit (target is the floor sample mean)", () => {
    expect(historicalFitSchema.safeParse(fit()).success).toBe(true);
    expect(historicalFitSchema.safeParse(fit({
      status: "unavailable", reason: "HISTORICAL_TRAINING_EXPOSURE_UNAVAILABLE",
      samples: [sample(null)], target_weight_bps: null,
    })).success).toBe(true);
  });

  it("refuses a frozen fit whose target is not the sample mean", () => {
    expect(historicalFitSchema.safeParse(fit({ target_weight_bps: 10000 })).success).toBe(false);
    expect(historicalFitSchema.safeParse(fit({ target_weight_bps: null })).success).toBe(false);
    expect(historicalFitSchema.safeParse(fit({
      samples: [sample(1000), sample(null, 2)], target_weight_bps: 1000,
    })).success).toBe(false);
    expect(historicalFitSchema.safeParse(fit({ reason: "HISTORICAL_X" })).success).toBe(false);
  });

  it("refuses an unavailable fit carrying a target or no reason", () => {
    expect(historicalFitSchema.safeParse(fit({
      status: "unavailable", reason: "HISTORICAL_TRAINING_EXPOSURE_UNAVAILABLE",
    })).success).toBe(false);
    expect(historicalFitSchema.safeParse(fit({
      status: "unavailable", target_weight_bps: null,
    })).success).toBe(false);
  });
});
