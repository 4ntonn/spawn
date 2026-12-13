import { describe, expect, it } from "vitest";
import { historicalAttemptSchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const DAY = 86400000;
const attempt = (overrides: Record<string, unknown> = {}) => ({
  index: 0, decision_id: HASH, decision_at_ms: DAY, feature_at_ms: DAY,
  donor_at_ms: null, fill_at_ms: null, score_at_ms: DAY + 2000,
  actual_delay_ms: 500, risk_day: 1,
  day_opening_equity: { numerator: "1000", denominator: "1" },
  day_opening_input_hash: HASH, outcome: "held" as const,
  reason: "HISTORICAL_NEUTRAL_HOLD", action: "hold" as const,
  target_weight_bps: null, achieved_base_weight_bps: 0, cluster_ids: [],
  feature_hash: HASH, decision_input_hash: HASH, causal_input_hash: HASH,
  fill_input_hash: null, score_input_hash: HASH, cost_input_hash: HASH,
  input_hash: HASH, comparable: true, costs_complete: true,
  valuation_complete: true, net_equity: { numerator: "1000", denominator: "1" },
  period_return: { numerator: "0", denominator: "1" },
  turnover_value: { numerator: "0", denominator: "1" },
  balances: [{ asset_id: "base", raw: "0" }, { asset_id: "quote", raw: "1000" }],
  charges: [], attempt_hash: HASH, ...overrides,
});

describe("historical attempt consistency", () => {
  it("keeps kernel-shaped held and filled attempts", () => {
    expect(historicalAttemptSchema.safeParse(attempt()).success).toBe(true);
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "filled", reason: "HISTORICAL_HYPOTHETICAL_FILL",
      action: "target", target_weight_bps: 5000,
      fill_at_ms: DAY + 500, fill_input_hash: HASH,
      turnover_value: { numerator: "250", denominator: "1" },
    })).success).toBe(true);
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "refused", action: "refuse", comparable: false,
      costs_complete: false, period_return: null,
    })).success).toBe(true);
    // Kernel-shaped no_fill: fillHash is set before fill() refuses, so the
    // attempt carries fill_input_hash with fill_at_ms null.
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "no_fill", reason: "HISTORICAL_DEPTH_OR_MINIMUM_NO_FILL",
      action: "target", target_weight_bps: 5000,
      actual_delay_ms: 2000, score_at_ms: DAY + 4000,
      fill_at_ms: null, fill_input_hash: HASH,
    })).success).toBe(true);
  });

  it("refuses comparability the attempt's own facts do not earn", () => {
    expect(historicalAttemptSchema.safeParse(attempt({
      costs_complete: false,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      period_return: null,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      comparable: false,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      valuation_complete: false, comparable: false, period_return: null,
    })).success).toBe(false);
  });

  it("refuses action, target, outcome and fill contradictions", () => {
    expect(historicalAttemptSchema.safeParse(attempt({
      action: "target", target_weight_bps: null,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      action: "reduce", target_weight_bps: 5000,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      target_weight_bps: 5000,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      fill_at_ms: DAY + 500, fill_input_hash: HASH,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "no_fill",
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "filled", action: "target", target_weight_bps: 5000,
      fill_at_ms: DAY + 400, fill_input_hash: HASH,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "filled", action: "target", target_weight_bps: 5000,
      fill_at_ms: DAY + 500, fill_input_hash: null,
    })).success).toBe(false);
  });

  it("refuses turnover and net equity the outcome does not earn", () => {
    // A fill always trades a nonzero delta at a positive price.
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "filled", reason: "HISTORICAL_HYPOTHETICAL_FILL",
      action: "target", target_weight_bps: 5000,
      fill_at_ms: DAY + 500, fill_input_hash: HASH,
    })).success).toBe(false);
    // No other outcome sets turnover.
    expect(historicalAttemptSchema.safeParse(attempt({
      turnover_value: { numerator: "250", denominator: "1" },
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      turnover_value: { numerator: "-1", denominator: "1" },
    })).success).toBe(false);
    // A recorded net equity is a positive valuation.
    expect(historicalAttemptSchema.safeParse(attempt({
      net_equity: { numerator: "0", denominator: "1" },
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      net_equity: { numerator: "-5", denominator: "1" },
    })).success).toBe(false);
  });

  it("refuses unpaired hashes and impossible timing", () => {
    expect(historicalAttemptSchema.safeParse(attempt({
      day_opening_input_hash: null,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      actual_delay_ms: null,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      donor_at_ms: DAY,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      feature_at_ms: DAY + 1,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      risk_day: 2,
    })).success).toBe(false);
  });
});
