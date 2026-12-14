import { describe, expect, it } from "vitest";
import { historicalFitSchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const sample = (at_ms: number, achieved: number | null) => ({
  at_ms, attempt_hash: HASH, achieved_base_weight_bps: achieved,
  outcome: "held" as const, reason: "HISTORICAL_NEUTRAL_HOLD",
});
const fit = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.historical-fit.v1" as const, registration_hash: HASH,
  rule: "training-post-attempt-mean-base-weight.v1" as const,
  status: "frozen" as const, reason: null, training_input_hash: HASH,
  canonical_cell_id: HASH,
  samples: [sample(1000, 1000), sample(2001, 2001)],
  target_weight_bps: 1500,
  scope: "static-training-average-not-dynamic-matching" as const,
  fit_hash: HASH, ...overrides,
});

describe("historical fit sample order", () => {
  it("keeps samples in decision order", () => {
    expect(historicalFitSchema.safeParse(fit()).success).toBe(true);
  });

  it("refuses samples that go backwards in time", () => {
    // Same samples, same mean target: only the order is wrong.
    expect(historicalFitSchema.safeParse(fit({
      samples: [sample(2001, 2001), sample(1000, 1000)],
    })).success).toBe(false);
    // Registration decisions strictly increase, so two samples at one
    // decision time are not a fit the kernel produced either.
    expect(historicalFitSchema.safeParse(fit({
      samples: [sample(1000, 1000), sample(1000, 2001)],
    })).success).toBe(false);
    expect(historicalFitSchema.safeParse(fit({
      status: "unavailable",
      reason: "HISTORICAL_TRAINING_EXPOSURE_UNAVAILABLE",
      samples: [sample(2001, null), sample(1000, null)],
      target_weight_bps: null,
    })).success).toBe(false);
  });
});
