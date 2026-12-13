import { describe, expect, it } from "vitest";
import {
  HISTORICAL_FAMILY, historicalInferenceSchema,
} from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const ratio = (numerator: string, denominator: string) => ({ numerator, denominator });
const interval = { low: ratio("1", "1000"), high: ratio("1", "1000") };
const descriptive = (id: string, terminal = false) => ({
  id, status: "descriptive" as const, reason: null, pair_hash: HASH,
  observations: 20, blocks: 20, clusters: 20, observed_mean: ratio("1", "1000"),
  block_percentile: interval, block_basic: interval,
  cluster_percentile: interval, cluster_basic: interval,
  conservative_union: interval, block_p: ratio("1", "2000"),
  cluster_p: ratio("1", "2000"), conservative_p: ratio("1", "2000"),
  holm_adjusted_p: terminal ? ratio("1", "200") : null,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const,
});
const unavailable = (id: string) => ({
  id, status: "unavailable" as const, reason: "HISTORICAL_X", pair_hash: HASH,
  observations: 0, blocks: 0, clusters: 0, observed_mean: null,
  block_percentile: null, block_basic: null, cluster_percentile: null,
  cluster_basic: null, conservative_union: null, block_p: null,
  cluster_p: null, conservative_p: null, holm_adjusted_p: null,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const,
});
const emptyTail = { lower: [], upper: [], exceedances: 0 };
const inference = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.historical-inference.v1" as const, registration_hash: HASH,
  cells_hash: HASH, state: "pending" as const, contrast_index: 0, replicate: 0,
  rng_state: 1, block: emptyTail, cluster: emptyTail, results: [], reason: null,
  qualification: "synthetic_descriptive_only" as const,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const, live_execution_available: false as const,
  ...overrides,
});
const complete = (results: unknown[]) => inference({
  state: "complete", contrast_index: 10, results,
});

describe("historical inference reachable states", () => {
  it("keeps kernel-shaped pending, running and complete states", () => {
    expect(historicalInferenceSchema.safeParse(inference()).success).toBe(true);
    expect(historicalInferenceSchema.safeParse(inference({
      state: "running", contrast_index: 1, results: [descriptive(HISTORICAL_FAMILY[0])],
    })).success).toBe(true);
    expect(historicalInferenceSchema.safeParse(
      complete(HISTORICAL_FAMILY.map(id => descriptive(id, true)))).success).toBe(true);
    expect(historicalInferenceSchema.safeParse(inference({
      state: "unavailable", contrast_index: 10, reason: "HISTORICAL_COMPLETE_FAMILY_UNAVAILABLE",
      results: [...HISTORICAL_FAMILY.slice(0, 9).map(id => descriptive(id, true)),
        unavailable(HISTORICAL_FAMILY[9])],
    })).success).toBe(true);
  });

  it("refuses a complete inference smuggling an unavailable result", () => {
    const forged = { ...unavailable(HISTORICAL_FAMILY[9]),
      conservative_union: interval, holm_adjusted_p: ratio("1", "200") };
    expect(historicalInferenceSchema.safeParse(complete(
      [...HISTORICAL_FAMILY.slice(0, 9).map(id => descriptive(id, true)), forged],
    )).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(complete(
      [...HISTORICAL_FAMILY.slice(0, 9).map(id => descriptive(id, true)),
        unavailable(HISTORICAL_FAMILY[9])],
    )).success).toBe(false);
  });

  it("refuses contrast/results drift, wrong result order and impossible tails", () => {
    expect(historicalInferenceSchema.safeParse(inference({
      state: "running", results: [descriptive(HISTORICAL_FAMILY[0])],
    })).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(inference({
      state: "running", contrast_index: 1, results: [descriptive(HISTORICAL_FAMILY[1])],
    })).success).toBe(false);
    const tail = { lower: [ratio("1", "10")], upper: [ratio("1", "10")], exceedances: 5 };
    expect(historicalInferenceSchema.safeParse(inference({
      state: "running", replicate: 1, block: tail,
      cluster: { ...tail, exceedances: 0 },
    })).success).toBe(false);
    const unsorted = { lower: [ratio("3", "10"), ratio("1", "10")],
      upper: [ratio("1", "10"), ratio("3", "10")], exceedances: 0 };
    const sorted = { lower: [ratio("1", "10"), ratio("3", "10")],
      upper: [ratio("1", "10"), ratio("3", "10")], exceedances: 0 };
    expect(historicalInferenceSchema.safeParse(inference({
      state: "running", replicate: 2, block: unsorted, cluster: sorted,
    })).success).toBe(false);
  });
});
