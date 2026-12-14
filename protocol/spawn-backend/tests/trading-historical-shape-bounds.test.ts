import { describe, expect, it } from "vitest";
import {
  historicalAttemptSchema, historicalCellSummarySchema,
} from "../src/trading/historical-evaluation-contracts";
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

const ratio = (numerator: string, denominator = "1") => ({ numerator, denominator });
const summary = (overrides: Record<string, unknown> = {}) => ({
  id: HASH, partition: "final" as const, stress_id: "fee1-min-delay500" as const,
  arm: "sentiment-flow" as const, state: "complete" as const, reason: null,
  attempts: 4, filled: 2, no_fills: 1, refused: 0, failed: 0,
  coverage_bps: 7500, initial_equity: ratio("1000"), net_equity: ratio("1100"),
  net_return: ratio("1", "10"), maximum_drawdown: ratio("1", "20"),
  turnover_value: ratio("25"),
  final_exposures: [{ asset_id: "base", raw: "0" }, { asset_id: "quote", raw: "1100" }],
  aggregate_charges: [{ kind: "data" as const, asset_id: "quote", amount_raw: "5" }],
  mean_base_weight_bps: 4500, target_mismatch_bps: -500,
  timing: [
    { decision_at_ms: 1000, actual_delay_ms: 500, outcome: "filled" as const, reason: "HISTORICAL_HYPOTHETICAL_FILL", input_hash: HASH },
    { decision_at_ms: 2000, actual_delay_ms: 500, outcome: "filled" as const, reason: "HISTORICAL_HYPOTHETICAL_FILL", input_hash: HASH },
    { decision_at_ms: 3000, actual_delay_ms: 500, outcome: "no_fill" as const, reason: "HISTORICAL_DEPTH_OR_MINIMUM_NO_FILL", input_hash: HASH },
    { decision_at_ms: 4000, actual_delay_ms: 500, outcome: "held" as const, reason: "HISTORICAL_NEUTRAL_HOLD", input_hash: HASH },
  ],
  attempts_hash: HASH, partition_input_hash: HASH,
  ...overrides,
});

describe("historical balance and charge shape bounds", () => {
  it("keeps kernel-shaped attempts and summaries", () => {
    expect(historicalAttemptSchema.safeParse(attempt()).success).toBe(true);
    expect(historicalCellSummarySchema.safeParse(summary()).success).toBe(true);
  });
  it("refuses balances and charges no kernel state carries", () => {
    expect(historicalAttemptSchema.safeParse(attempt({
      balances: ["a", "b", "c", "d"].map(asset_id => ({ asset_id, raw: "0" })),
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      charges: ["data", "model", "operating", "failed_attempt", "native", "venue"]
        .map(kind => ({ kind, asset_id: "quote", amount_raw: "1" })),
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      final_exposures: ["a", "b", "c", "d"].map(asset_id => ({ asset_id, raw: "0" })),
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      aggregate_charges: ["data", "model", "operating", "failed_attempt", "native", "venue"]
        .flatMap(kind => ["a", "b", "c", "d"].map(asset_id =>
          ({ kind, asset_id, amount_raw: "1" })))
        .sort((x, y) => `${x.kind}:${x.asset_id}` < `${y.kind}:${y.asset_id}` ? -1 : 1)
        .slice(0, 19),
    })).success).toBe(false);
  });
});
