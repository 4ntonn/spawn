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
  turnover_value: ratio("0"),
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

describe("historical cell summary consistency", () => {
  it("keeps a kernel-shaped complete summary", () => {
    expect(historicalCellSummarySchema.safeParse(summary()).success).toBe(true);
    expect(historicalCellSummarySchema.safeParse(summary({
      arm: "training-average-exposure", target_mismatch_bps: 123,
    })).success).toBe(true);
  });

  it("refuses outcome counts that outnumber the attempts", () => {
    expect(historicalCellSummarySchema.safeParse(summary({ filled: 4 })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({ failed: 2 })).success).toBe(false);
  });

  it("refuses a complete summary without equities, or an impossible drawdown", () => {
    expect(historicalCellSummarySchema.safeParse(summary({ net_equity: null })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({ reason: "X" })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      maximum_drawdown: ratio("3", "2"),
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      maximum_drawdown: ratio("-1", "2"),
    })).success).toBe(false);
  });

  it("refuses duplicated exposures/charges and a wrong target mismatch", () => {
    expect(historicalCellSummarySchema.safeParse(summary({
      final_exposures: [{ asset_id: "base", raw: "0" }, { asset_id: "base", raw: "1" }],
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      aggregate_charges: [
        { kind: "native", asset_id: "quote", amount_raw: "1" },
        { kind: "data", asset_id: "quote", amount_raw: "1" },
      ],
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      target_mismatch_bps: 0,
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      mean_base_weight_bps: null,
    })).success).toBe(false);
  });

  it("refuses timing that does not account for every attempt", () => {
    expect(historicalCellSummarySchema.safeParse(summary({
      timing: [],
    })).success).toBe(false);
    const rows = summary().timing;
    expect(historicalCellSummarySchema.safeParse(summary({
      timing: [rows[1], rows[0], rows[2], rows[3]],
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      timing: rows.map((row, i) =>
        i === 3 ? { ...row, outcome: "refused" as const } : row),
    })).success).toBe(false);
  });

  it("refuses a net return its equities do not earn", () => {
    expect(historicalCellSummarySchema.safeParse(summary({
      net_return: ratio("0"),
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      net_return: null,
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      state: "partial", reason: "HISTORICAL_INCOMPLETE_COMPARABILITY",
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      state: "partial", reason: "HISTORICAL_INCOMPLETE_COMPARABILITY",
      net_equity: null, net_return: null, maximum_drawdown: null,
    })).success).toBe(true);
    // Zero equities make the return identity vacuous: any net_return
    // would satisfy it, and no complete cell carries them.
    expect(historicalCellSummarySchema.safeParse(summary({
      initial_equity: ratio("0"), net_equity: ratio("0"),
      net_return: ratio("5"),
    })).success).toBe(false);
    expect(historicalCellSummarySchema.safeParse(summary({
      net_equity: ratio("0"), net_return: ratio("-1"),
    })).success).toBe(false);
  });
});
