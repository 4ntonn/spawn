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
const unavailable = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, status: "unavailable" as const, reason: "HISTORICAL_X", pair_hash: HASH,
  observations: 0, blocks: 0, clusters: 0, observed_mean: null,
  block_percentile: null, block_basic: null, cluster_percentile: null,
  cluster_basic: null, conservative_union: null, block_p: null,
  cluster_p: null, conservative_p: null, holm_adjusted_p: null,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const, ...overrides,
});
const inference = (overrides: Record<string, unknown> = {}) => ({
  version: "spawn.historical-inference.v1" as const, registration_hash: HASH,
  cells_hash: HASH, state: "pending" as const, contrast_index: 0, replicate: 0,
  rng_state: 1, block: { lower: [], upper: [], exceedances: 0 },
  cluster: { lower: [], upper: [], exceedances: 0 }, results: [], reason: null,
  qualification: "synthetic_descriptive_only" as const,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const, live_execution_available: false as const,
  ...overrides,
});

const terminal = (reason: string) => inference({
  state: "unavailable", contrast_index: 10, reason,
  results: [...HISTORICAL_FAMILY.slice(0, 9).map(id => descriptive(id, true)),
    unavailable(HISTORICAL_FAMILY[9])],
});
describe("historical inference unavailable reason", () => {
  it("keeps the family-unavailable terminal state", () => {
    expect(historicalInferenceSchema.safeParse(
      terminal("HISTORICAL_COMPLETE_FAMILY_UNAVAILABLE")).success).toBe(true);
  });
  it("refuses any other reason on that state", () => {
    expect(historicalInferenceSchema.safeParse(
      terminal("HISTORICAL_X")).success).toBe(false);
  });
});
