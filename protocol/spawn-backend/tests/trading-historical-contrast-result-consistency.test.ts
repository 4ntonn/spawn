import { describe, expect, it } from "vitest";
import {
  HISTORICAL_FAMILY, historicalInferenceSchema,
} from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const ratio = (numerator: string, denominator: string) => ({ numerator, denominator });
const interval = { low: ratio("1", "1000"), high: ratio("1", "1000") };
const descriptive = (overrides: Record<string, unknown> = {}) => ({
  id: HISTORICAL_FAMILY[0], status: "descriptive" as const, reason: null,
  pair_hash: HASH, observations: 20, blocks: 20, clusters: 20,
  observed_mean: ratio("1", "1000"),
  block_percentile: interval, block_basic: interval,
  cluster_percentile: interval, cluster_basic: interval,
  conservative_union: interval, block_p: ratio("1", "2000"),
  cluster_p: ratio("1", "1000"), conservative_p: ratio("1", "1000"),
  holm_adjusted_p: null,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const,
  ...overrides,
});
const unavailable = (overrides: Record<string, unknown> = {}) => ({
  id: HISTORICAL_FAMILY[0], status: "unavailable" as const,
  reason: "HISTORICAL_X", pair_hash: HASH,
  observations: 0, blocks: 0, clusters: 0, observed_mean: null,
  block_percentile: null, block_basic: null, cluster_percentile: null,
  cluster_basic: null, conservative_union: null, block_p: null,
  cluster_p: null, conservative_p: null, holm_adjusted_p: null,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const,
  ...overrides,
});
const running = (result: unknown) => ({
  version: "spawn.historical-inference.v1" as const, registration_hash: HASH,
  cells_hash: HASH, state: "running" as const, contrast_index: 1, replicate: 0,
  rng_state: 1,
  block: { lower: [], upper: [], exceedances: 0 },
  cluster: { lower: [], upper: [], exceedances: 0 },
  results: [result], reason: null,
  qualification: "synthetic_descriptive_only" as const,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const, live_execution_available: false as const,
});

describe("historical contrast result consistency", () => {
  it("keeps kernel-shaped descriptive and unavailable results", () => {
    expect(historicalInferenceSchema.safeParse(
      running(descriptive())).success).toBe(true);
    expect(historicalInferenceSchema.safeParse(
      running(unavailable())).success).toBe(true);
    // Unavailable after a pairing was read: counts and mean are present.
    expect(historicalInferenceSchema.safeParse(running(unavailable({
      observations: 20, blocks: 20, clusters: 20,
      observed_mean: ratio("1", "1000"),
    }))).success).toBe(true);
  });

  it("refuses descriptive results without the units or mean they ran on", () => {
    expect(historicalInferenceSchema.safeParse(running(descriptive({
      observed_mean: null,
    }))).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(running(descriptive({
      blocks: 19,
    }))).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(running(descriptive({
      clusters: 19,
    }))).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(running(descriptive({
      observations: 20, blocks: 21,
    }))).success).toBe(false);
  });

  it("refuses a conservative p or union the statistics do not earn", () => {
    expect(historicalInferenceSchema.safeParse(running(descriptive({
      conservative_p: ratio("1", "2000"),
    }))).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(running(descriptive({
      conservative_union: { low: ratio("1", "500"), high: ratio("1", "1000") },
    }))).success).toBe(false);
  });

  it("refuses unavailable counts that contradict the observed mean", () => {
    expect(historicalInferenceSchema.safeParse(running(unavailable({
      observed_mean: ratio("1", "1000"),
    }))).success).toBe(false);
    expect(historicalInferenceSchema.safeParse(running(unavailable({
      observations: 20, observed_mean: ratio("1", "1000"),
    }))).success).toBe(false);
  });
});
