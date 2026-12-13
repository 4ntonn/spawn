import { describe, expect, it } from "vitest";
import { historicalInferenceSchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const ratio = (numerator: string, denominator: string) => ({ numerator, denominator });
const result = {
  id: "fee1-min-delay500:sentiment-flow-minus-price-flow-only",
  status: "descriptive" as const, reason: null, pair_hash: HASH,
  observations: 20, blocks: 20, clusters: 20,
  observed_mean: ratio("1", "1000"),
  block_percentile: { low: ratio("1", "1000"), high: ratio("1", "1000") },
  block_basic: { low: ratio("1", "1000"), high: ratio("1", "1000") },
  cluster_percentile: { low: ratio("1", "1000"), high: ratio("1", "1000") },
  cluster_basic: { low: ratio("1", "1000"), high: ratio("1", "1000") },
  conservative_union: { low: ratio("1", "1000"), high: ratio("1", "1000") },
  block_p: ratio("1", "2000"), cluster_p: ratio("1", "2000"),
  conservative_p: ratio("1", "2000"), holm_adjusted_p: null,
  inference_qualification: "unavailable" as const, economic_claim: "unavailable" as const,
};
const inference = (value: unknown) => ({
  version: "spawn.historical-inference.v1" as const, registration_hash: HASH, cells_hash: HASH,
  state: "running" as const, contrast_index: 1, replicate: 0, rng_state: 1,
  block: { lower: [], upper: [], exceedances: 0 },
  cluster: { lower: [], upper: [], exceedances: 0 },
  results: [value], reason: null, qualification: "synthetic_descriptive_only" as const,
  inference_qualification: "unavailable" as const, economic_claim: "unavailable" as const,
  live_execution_available: false as const,
});

describe("historical contrast probabilities and intervals", () => {
  it("keeps a kernel-shaped contrast result", () => {
    expect(historicalInferenceSchema.safeParse(inference(result)).success).toBe(true);
  });

  it("refuses a p-value outside [0, 1]", () => {
    for (const field of ["block_p", "cluster_p", "conservative_p", "holm_adjusted_p"]) {
      for (const bad of [ratio("3", "2"), ratio("-1", "2")]) {
        expect(historicalInferenceSchema.safeParse(
          inference({ ...result, [field]: bad })).success).toBe(false);
      }
    }
  });

  it("refuses an interval whose low exceeds its high", () => {
    const inverted = { low: ratio("2", "1000"), high: ratio("1", "1000") };
    expect(historicalInferenceSchema.safeParse(
      inference({ ...result, conservative_union: inverted })).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(
      inference({ ...result, block_percentile: inverted })).success).toBe(false);
  });
});
