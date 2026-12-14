import { describe, expect, it } from "vitest";
import { historicalInferenceSchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const ratio = (numerator: string, denominator = "1") => ({ numerator, denominator });
// Observed 1/1000, percentile [0, 1/500]: the basic interval is the
// reflection [2/1000 - 1/500, 2/1000 - 0] = [0, 1/500].
const interval = { low: ratio("0"), high: ratio("1", "500") };
const result = {
  id: "fee1-min-delay500:sentiment-flow-minus-price-flow-only",
  status: "descriptive" as const, reason: null, pair_hash: HASH,
  observations: 20, blocks: 20, clusters: 20,
  observed_mean: ratio("1", "1000"),
  block_percentile: interval, block_basic: interval,
  cluster_percentile: interval, cluster_basic: interval,
  conservative_union: interval, block_p: ratio("1", "2000"),
  cluster_p: ratio("3", "2000"), conservative_p: ratio("3", "2000"),
  holm_adjusted_p: null,
  inference_qualification: "unavailable" as const, economic_claim: "unavailable" as const,
};
const inference = (value: unknown) => ({
  version: "spawn.historical-inference.v1" as const, registration_hash: HASH,
  cells_hash: HASH, state: "running" as const, contrast_index: 1, replicate: 0,
  rng_state: 1,
  block: { lower: [], upper: [], exceedances: 0 },
  cluster: { lower: [], upper: [], exceedances: 0 },
  results: [value], reason: null, qualification: "synthetic_descriptive_only" as const,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const, live_execution_available: false as const,
});

describe("historical contrast basic interval and p-value grid", () => {
  it("keeps a kernel-shaped contrast result", () => {
    expect(historicalInferenceSchema.safeParse(inference(result)).success)
      .toBe(true);
  });

  it("refuses a basic interval that is not the percentile reflection", () => {
    const forged = { low: ratio("0"), high: ratio("1", "1000") };
    expect(historicalInferenceSchema.safeParse(
      inference({ ...result, block_basic: forged })).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(
      inference({ ...result, cluster_basic: forged })).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(
      inference({ ...result, observed_mean: null })).success).toBe(false);
  });

  it("refuses p-values off the (exceedances + 1) / 2000 grid", () => {
    for (const field of ["block_p", "cluster_p", "conservative_p"]) {
      for (const bad of [ratio("0"), ratio("1", "3"), ratio("1", "4000")]) {
        expect(historicalInferenceSchema.safeParse(
          inference({ ...result, [field]: bad })).success).toBe(false);
      }
    }
  });

  it("refuses invalid ratios without throwing", () => {
    // The ratio refinements are continuable: a zero denominator must
    // surface as a validation failure, not a RangeError from the
    // grid/reflection arithmetic.
    for (const bad of [ratio("1", "0"), ratio("1", "-2000")]) {
      expect(() => historicalInferenceSchema.safeParse(
        inference({ ...result, block_p: bad }))).not.toThrow();
      expect(historicalInferenceSchema.safeParse(
        inference({ ...result, block_p: bad })).success).toBe(false);
      expect(historicalInferenceSchema.safeParse(inference({
        ...result, block_basic: { low: bad, high: ratio("1", "500") },
      })).success).toBe(false);
      expect(historicalInferenceSchema.safeParse(
        inference({ ...result, observed_mean: bad })).success).toBe(false);
    }
  });
});
