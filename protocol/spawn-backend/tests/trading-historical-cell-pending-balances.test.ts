import { describe, expect, it } from "vitest";
import { historicalCellSchema } from "../src/trading/historical-evaluation-contracts";
const HASH = `sha256:${"a".repeat(64)}`;
const DAY = 86400000;
const balances = [{ asset_id: "base", raw: "0" }, { asset_id: "quote", raw: "1000" }];
const attempt = (index: number, overrides: Record<string, unknown> = {}) => ({
  index, decision_id: HASH, decision_at_ms: DAY + index * 10000,
  feature_at_ms: DAY + index * 10000, donor_at_ms: null, fill_at_ms: null,
  score_at_ms: DAY + index * 10000 + 2000, actual_delay_ms: 500, risk_day: 1,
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
  balances, charges: [], attempt_hash: HASH, ...overrides,
});
const cell = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.historical-cell.v1" as const, id: HASH,
  registration_hash: HASH, dataset_hash: HASH, partition: "train" as const,
  stress_id: "fee1-min-delay500" as const, arm: "sentiment-flow" as const,
  partition_input_hash: HASH, cursor: 2, state: "complete" as const,
  reason: null, initial_equity: { numerator: "1000", denominator: "1" },
  balances, attempts: [attempt(0), attempt(1)], ...overrides,
});

const pending = (overrides: Record<string, unknown> = {}) => cell({
  state: "pending", cursor: 0, attempts: [],
  partition_input_hash: null, initial_equity: null, ...overrides,
});
describe("historical pending cell balances", () => {
  it("keeps the starting balances createCells seeds", () => {
    expect(historicalCellSchema.safeParse(pending()).success).toBe(true);
  });
  it("refuses pending balances no registration starts from", () => {
    expect(historicalCellSchema.safeParse(pending({
      balances: [{ asset_id: "base", raw: "1" }, balances[1]],
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(pending({
      balances: [balances[0], { asset_id: "quote", raw: "0" }],
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(pending({
      balances: [...balances, { asset_id: "native", raw: "1" }],
    })).success).toBe(false);
    // Swapped seed: funded base with an empty quote.
    expect(historicalCellSchema.safeParse(pending({
      balances: [{ asset_id: "base", raw: "1000" }, { asset_id: "quote", raw: "0" }],
    })).success).toBe(false);
    expect(historicalCellSchema.safeParse(pending({
      balances: [{ asset_id: "base", raw: "0" }, { asset_id: "base", raw: "1000" }],
    })).success).toBe(false);
  });
});
