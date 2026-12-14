import { describe, expect, it } from "vitest";
import {
  HISTORICAL_ARMS, HISTORICAL_FAMILY, HISTORICAL_STRESSES,
  historicalReportSchema,
} from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const ratio = (numerator: string, denominator = "1") => ({ numerator, denominator });
const interval = { low: ratio("1", "1000"), high: ratio("1", "1000") };
const summary = (partition: string, stress_id: string, arm: string) => ({
  id: HASH, partition, stress_id, arm, state: "complete" as const, reason: null,
  attempts: 20, filled: 20, no_fills: 0, refused: 0, failed: 0,
  coverage_bps: 10000, initial_equity: ratio("1000"),
  net_equity: ratio(arm === "sentiment-flow" ? "1100" : "1000"),
  net_return: ratio(arm === "sentiment-flow" ? "1" : "0", arm === "sentiment-flow" ? "10" : "1"), maximum_drawdown: ratio(arm === "sentiment-flow" ? "0" : "1", arm === "sentiment-flow" ? "1" : "10"),
  turnover_value: ratio("0"),
  final_exposures: [{ asset_id: "base", raw: "0" }, { asset_id: "quote", raw: "1000" }],
  aggregate_charges: [], mean_base_weight_bps: 5000, target_mismatch_bps: 0,
  timing: Array.from({ length: 20 }, (_, i) => ({
    decision_at_ms: 1000 * (i + 1),
    actual_delay_ms: stress_id === "fee2-min-delay2000" ? 2000 : 500,
    outcome: "filled" as const, reason: "HISTORICAL_HYPOTHETICAL_FILL",
    input_hash: HASH,
  })),
  attempts_hash: HASH, partition_input_hash: HASH,
});
const cells = () => ["train", "calibration", "final"].flatMap(partition =>
  HISTORICAL_STRESSES.flatMap(stress =>
    HISTORICAL_ARMS.map(arm => summary(partition, stress.id, arm))));
const result = (id: string) => ({
  id, status: "descriptive" as const, reason: null, pair_hash: HASH,
  observations: 20, blocks: 20, clusters: 20, observed_mean: ratio("1", "1000"),
  block_percentile: interval, block_basic: interval,
  cluster_percentile: interval, cluster_basic: interval,
  conservative_union: interval, block_p: ratio("1", "2000"),
  cluster_p: ratio("1", "2000"), conservative_p: ratio("1", "2000"),
  holm_adjusted_p: ratio("1", "200"),
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const,
});
const report = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.historical-report.v1" as const, registration_hash: HASH,
  dataset_hash: HASH,
  qualification: {
    authorship: "synthetic_fixture" as const,
    authentication: "unqualified" as const,
    fixture_id: "paired-revision-v1" as const,
    external_untouchedness: "unqualified" as const,
  },
  cells_hash: HASH, fit_hash: HASH, inference_hash: HASH,
  family_complete: true, mechanical_success: true, cells: cells(),
  inference: {
    version: "spawn.historical-inference.v1" as const, registration_hash: HASH,
    cells_hash: HASH, state: "complete" as const, contrast_index: 10,
    replicate: 0, rng_state: 1,
    block: { lower: [], upper: [], exceedances: 0 },
    cluster: { lower: [], upper: [], exceedances: 0 },
    results: HISTORICAL_FAMILY.map(result), reason: null,
    qualification: "synthetic_descriptive_only" as const,
    inference_qualification: "unavailable" as const,
    economic_claim: "unavailable" as const, live_execution_available: false as const,
  },
  economic_claim: "unavailable" as const, live_execution_available: false as const,
  stress_attribution: "coupled-fee-and-minimum-delay-not-factorial" as const,
  exposure_comparator: "static-training-average-not-dynamic-matching" as const,
  ...overrides,
});

describe("historical report verdicts", () => {
  it("keeps a report whose contents earn both verdicts, and one that earns neither", () => {
    expect(historicalReportSchema.safeParse(report()).success).toBe(true);
    const incomplete = cells().map((cell, i) => i === 0
      ? { ...cell, state: "partial" as const,
          reason: "HISTORICAL_INCOMPLETE_COMPARABILITY", coverage_bps: 5000,
          net_equity: null, net_return: null, maximum_drawdown: null }
      : cell);
    expect(historicalReportSchema.safeParse(report({
      cells: incomplete, family_complete: false, mechanical_success: false,
    })).success).toBe(true);
  });

  it("refuses verdicts the embedded cells and inference do not earn", () => {
    const incomplete = cells();
    incomplete[0] = { ...incomplete[0], coverage_bps: 9999 };
    expect(historicalReportSchema.safeParse(report({
      cells: incomplete,
    })).success).toBe(false);
    expect(historicalReportSchema.safeParse(report({
      cells: cells().slice(1), family_complete: false, mechanical_success: false,
    })).success).toBe(false);
    expect(historicalReportSchema.safeParse(report({
      mechanical_success: false,
    })).success).toBe(false);
    const weak = report();
    weak.inference.results[0] = {
      ...weak.inference.results[0], holm_adjusted_p: ratio("1", "10"),
    };
    expect(historicalReportSchema.safeParse(weak).success).toBe(false);
    const duplicated = report();
    duplicated.inference.results = duplicated.inference.results.map(() =>
      result(HISTORICAL_FAMILY[0]));
    expect(historicalReportSchema.safeParse(duplicated).success).toBe(false);
    const foreign = report();
    foreign.inference.results[9] = result("not-a-family-contrast");
    expect(historicalReportSchema.safeParse(foreign).success).toBe(false);
    // Beaten treatment: final 900 on initial 1000 earns -1/10, so the
    // report parses with mechanical_success false and refuses true.
    const beaten = cells().map(cell =>
      cell.partition === "final" && cell.arm === "sentiment-flow"
        ? { ...cell, net_equity: ratio("900"), net_return: ratio("-1", "10") }
        : cell);
    expect(historicalReportSchema.safeParse(report({
      cells: beaten, mechanical_success: false,
    })).success).toBe(true);
    expect(historicalReportSchema.safeParse(report({
      cells: beaten,
    })).success).toBe(false);
  });
});
