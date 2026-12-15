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

describe("historical fit unavailable reason", () => {
  it("keeps an unavailable fit carrying its unavailable reason", () => {
    expect(historicalFitSchema.safeParse(fit({
      status: "unavailable", reason: "HISTORICAL_TRAINING_EXPOSURE_UNAVAILABLE",
      samples: [sample(null)], target_weight_bps: null,
    })).success).toBe(true);
  });
  it("refuses an unavailable fit carrying another reason", () => {
    expect(historicalFitSchema.safeParse(fit({
      status: "unavailable", reason: "HISTORICAL_X",
      samples: [sample(null)], target_weight_bps: null,
    })).success).toBe(false);
  });
});
