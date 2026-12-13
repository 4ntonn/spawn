import { describe, expect, it } from "vitest";
import { historicalCellSummarySchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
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
  timing: [], attempts_hash: HASH, partition_input_hash: HASH,
  ...overrides,
});

describe("historical summary turnover sign", () => {
  it("keeps a summary with positive or zero turnover", () => {
    expect(historicalCellSummarySchema.safeParse(summary()).success).toBe(true);
    expect(historicalCellSummarySchema.safeParse(summary({
      turnover_value: ratio("0"),
    })).success).toBe(true);
  });

  it("refuses a negative turnover total", () => {
    expect(historicalCellSummarySchema.safeParse(summary({
      turnover_value: ratio("-1"),
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      turnover_value: ratio("-1", "1000"),
    })).success).toBe(false);
  });
});
