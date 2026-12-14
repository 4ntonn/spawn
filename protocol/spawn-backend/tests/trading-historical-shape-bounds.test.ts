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

describe("historical attempt charge shape bound", () => {
  it("keeps kernel-shaped attempts", () => {
    expect(historicalAttemptSchema.safeParse(attempt()).success).toBe(true);
  });
  it("keeps five charges and balances past three assets", () => {
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "filled", action: "target", target_weight_bps: 5000,
      fill_at_ms: DAY + 500, fill_input_hash: HASH,
      turnover_value: { numerator: "1", denominator: "1" },
      balances: ["base", "quote", "native-a", "native-b"]
        .map(asset_id => ({ asset_id, raw: "0" })),
      charges: ["data", "model", "operating", "native", "venue"]
        .map(kind => ({ kind, asset_id: "quote", amount_raw: "1" })),
    })).success).toBe(true);
  });
  it("refuses charges no kernel state carries", () => {
    expect(historicalAttemptSchema.safeParse(attempt({
      charges: ["data", "model", "operating", "failed_attempt", "native", "venue"]
        .map(kind => ({ kind, asset_id: "quote", amount_raw: "1" })),
    })).success).toBe(false);
  });
});
