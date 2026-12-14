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
  target_weight_bps: null, achieved_base_weight_bps: 0, cluster_ids: [] as string[],
  feature_hash: HASH, decision_input_hash: HASH, causal_input_hash: HASH,
  fill_input_hash: null, score_input_hash: HASH, cost_input_hash: HASH,
  input_hash: HASH, comparable: true, costs_complete: true,
  valuation_complete: true, net_equity: { numerator: "1000", denominator: "1" },
  period_return: { numerator: "0", denominator: "1" },
  turnover_value: { numerator: "0", denominator: "1" },
  balances: [{ asset_id: "base", raw: "0" }, { asset_id: "quote", raw: "1000" }],
  charges: [] as { kind: string; asset_id: string; amount_raw: string }[],
  attempt_hash: HASH, ...overrides,
});

describe("historical attempt fill evidence", () => {
  it("keeps a no_fill attempt carrying its attempted fill hash", () => {
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "no_fill", action: "target", target_weight_bps: 5000,
      fill_input_hash: HASH,
    })).success).toBe(true);
  });
  it("refuses a fill hash on a held attempt or without execution evidence", () => {
    expect(historicalAttemptSchema.safeParse(attempt({
      fill_input_hash: HASH,
    })).success).toBe(false);
    expect(historicalAttemptSchema.safeParse(attempt({
      outcome: "no_fill", action: "target", target_weight_bps: 5000,
      fill_input_hash: HASH, actual_delay_ms: null, cost_input_hash: null,
    })).success).toBe(false);
  });
});


it("keeps the byte-exhausted rewrite's fill evidence but requires its actual execution inputs", () => {
  const exhausted = attempt({
    outcome: "failed", action: "refuse", reason: "HISTORICAL_ATTEMPT_BYTES_EXHAUSTED",
    fill_input_hash: HASH, comparable: false, costs_complete: false,
    valuation_complete: false, net_equity: null, period_return: null,
  });
  expect(historicalAttemptSchema.safeParse(exhausted).success).toBe(true);
  expect(historicalAttemptSchema.safeParse({ ...exhausted, reason: "OTHER_FAILURE" }).success).toBe(false);
  expect(historicalAttemptSchema.safeParse({ ...exhausted, actual_delay_ms: null, cost_input_hash: null }).success).toBe(false);
});

it("refuses a fill hash without decision valuation evidence", () => {
  // fill_input_hash is set only after requireFact(before), so a carried
  // hash implies the decision valuation succeeded.
  expect(historicalAttemptSchema.safeParse(attempt({
    outcome: "no_fill", action: "target", target_weight_bps: 5000,
    fill_input_hash: HASH, decision_input_hash: null,
    feature_hash: null, causal_input_hash: null,
    achieved_base_weight_bps: null,
  })).success).toBe(false);
  expect(historicalAttemptSchema.safeParse(attempt({
    outcome: "failed", action: "refuse",
    reason: "HISTORICAL_ATTEMPT_BYTES_EXHAUSTED",
    fill_input_hash: HASH, decision_input_hash: null,
    feature_hash: null, causal_input_hash: null,
    achieved_base_weight_bps: null, comparable: false,
    costs_complete: false, valuation_complete: false,
    net_equity: null, period_return: null,
  })).success).toBe(false);
});
