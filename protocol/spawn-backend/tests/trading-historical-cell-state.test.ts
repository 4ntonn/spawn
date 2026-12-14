import { describe, expect, it } from "vitest";
import { historicalCellSchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const DAY = 86400000;
const balances = [{ asset_id: "base", raw: "0" }, { asset_id: "quote", raw: "1000" }];
const attempt = (index: number, comparable = true, outcome = "held") => ({
  index, decision_id: HASH, decision_at_ms: DAY + index * 10000,
  feature_at_ms: DAY + index * 10000, donor_at_ms: null, fill_at_ms: null,
  score_at_ms: DAY + index * 10000 + 2000, actual_delay_ms: 500, risk_day: 1,
  day_opening_equity: { numerator: "1000", denominator: "1" },
  day_opening_input_hash: HASH, outcome, reason: "HISTORICAL_NEUTRAL_HOLD",
  action: "hold" as const, target_weight_bps: null,
  achieved_base_weight_bps: 0, cluster_ids: [], feature_hash: HASH,
  decision_input_hash: HASH, causal_input_hash: HASH, fill_input_hash: null,
  score_input_hash: HASH, cost_input_hash: HASH, input_hash: HASH,
  comparable, costs_complete: comparable, valuation_complete: true,
  net_equity: { numerator: "1000", denominator: "1" },
  period_return: comparable ? { numerator: "0", denominator: "1" } : null,
  turnover_value: { numerator: "0", denominator: "1" },
  balances, charges: [], attempt_hash: HASH,
});
const cell = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.historical-cell.v1" as const, id: HASH,
  registration_hash: HASH, dataset_hash: HASH, partition: "train" as const,
  stress_id: "fee1-min-delay500" as const, arm: "sentiment-flow" as const,
  partition_input_hash: HASH, cursor: 2, state: "complete" as const,
  reason: null, initial_equity: { numerator: "1000", denominator: "1" },
  balances, attempts: [attempt(0), attempt(1)], ...overrides,
});

describe("historical cell reachable states", () => {
  it("keeps kernel-shaped pending, running and terminal cells", () => {
    expect(historicalCellSchema.safeParse(cell({
      state: "pending", cursor: 0, attempts: [],
      partition_input_hash: null, initial_equity: null,
    })).success).toBe(true);
    expect(historicalCellSchema.safeParse(cell({
      state: "running", cursor: 1, attempts: [attempt(0)],
    })).success).toBe(true);
    expect(historicalCellSchema.safeParse(cell()).success).toBe(true);
    expect(historicalCellSchema.safeParse(cell({
      state: "partial", reason: "HISTORICAL_INCOMPLETE_COMPARABILITY",
      attempts: [attempt(0), attempt(1, false)],
    })).success).toBe(true);
    expect(historicalCellSchema.safeParse(cell({
      state: "incomparable", reason: "HISTORICAL_INCOMPLETE_COMPARABILITY",
      attempts: [attempt(0, false), attempt(1, false)],
    })).success).toBe(true);
    expect(historicalCellSchema.safeParse(cell({
      state: "failed", reason: "HISTORICAL_ATTEMPT_BYTES_EXHAUSTED",
      cursor: 1, attempts: [{ ...attempt(0, false, "failed"),
        action: "refuse", achieved_base_weight_bps: null,
        valuation_complete: false, net_equity: null,
        reason: "HISTORICAL_ATTEMPT_BYTES_EXHAUSTED" }],
    })).success).toBe(true);
  });

  it("refuses a complete cell smuggling an incomparable attempt", () => {
    expect(historicalCellSchema.safeParse(cell({
      attempts: [attempt(0), attempt(1, false)],
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(cell({
      state: "partial", reason: "HISTORICAL_INCOMPLETE_COMPARABILITY",
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(cell({
      state: "incomparable", reason: "HISTORICAL_INCOMPLETE_COMPARABILITY",
      attempts: [attempt(0, false), attempt(1)],
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(cell({
      initial_equity: null,
    })).success).toBe(false);
  });

  it("refuses cursor, index, balance and pending drift", () => {
    expect(historicalCellSchema.safeParse(cell({ cursor: 1 })).success).toBe(false);
    expect(historicalCellSchema.safeParse(cell({
      attempts: [attempt(0), attempt(0)],
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(cell({
      balances: [{ asset_id: "base", raw: "1" }, balances[1]],
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(cell({
      state: "pending", cursor: 1, attempts: [attempt(0)],
      partition_input_hash: null, initial_equity: null,
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(cell({
      state: "failed", reason: "HISTORICAL_ATTEMPT_BYTES_EXHAUSTED",
    })).success).toBe(false);
  });
});
