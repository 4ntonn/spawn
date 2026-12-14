import { describe, expect, it } from "vitest";
import {
  HISTORICAL_FAMILY, historicalInferenceSchema,
} from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const ratio = (numerator: string, denominator = "1") => ({ numerator, denominator });
const interval = { low: ratio("0"), high: ratio("1", "500") };
const descriptive = (index: number, conservative: unknown, holm: unknown) => ({
  id: HISTORICAL_FAMILY[index], status: "descriptive" as const, reason: null,
  pair_hash: HASH, observations: 20, blocks: 20, clusters: 20,
  observed_mean: ratio("1", "1000"),
  block_percentile: interval, block_basic: interval,
  cluster_percentile: interval, cluster_basic: interval,
  conservative_union: interval, block_p: conservative,
  cluster_p: conservative, conservative_p: conservative,
  holm_adjusted_p: holm,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const,
});
const unavailable = (index: number) => ({
  id: HISTORICAL_FAMILY[index], status: "unavailable" as const,
  reason: "HISTORICAL_X", pair_hash: HASH, observations: 0, blocks: 0,
  clusters: 0, observed_mean: null, block_percentile: null,
  block_basic: null, cluster_percentile: null, cluster_basic: null,
  conservative_union: null, block_p: null, cluster_p: null,
  conservative_p: null, holm_adjusted_p: null,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const,
});
const terminal = (state: string, results: unknown[]) => ({
  version: "spawn.historical-inference.v1" as const, registration_hash: HASH,
  cells_hash: HASH, state, contrast_index: HISTORICAL_FAMILY.length,
  replicate: 0, rng_state: 1,
  block: { lower: [], upper: [], exceedances: 0 },
  cluster: { lower: [], upper: [], exceedances: 0 },
  results, reason: state === "unavailable" ? "HISTORICAL_COMPLETE_FAMILY_UNAVAILABLE" : null,
  qualification: "synthetic_descriptive_only" as const,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const, live_execution_available: false as const,
});

describe("historical Holm adjustment", () => {
  it("keeps the adjustment holm() computes", () => {
    // Every conservative p is 1/1000: the smallest scales by ten to
    // 1/100 and the running maximum holds there for the whole family.
    const uniform = HISTORICAL_FAMILY.map((_, index) =>
      descriptive(index, ratio("1", "1000"), ratio("1", "100")));
    expect(historicalInferenceSchema.safeParse(
      terminal("complete", uniform)).success).toBe(true);
    // The largest conservative p sorts last and scales by one.
    const skewed = HISTORICAL_FAMILY.map((_, index) => index === 0
      ? descriptive(index, ratio("1", "10"), ratio("1", "10"))
      : descriptive(index, ratio("1", "1000"), ratio("1", "100")));
    expect(historicalInferenceSchema.safeParse(
      terminal("complete", skewed)).success).toBe(true);
    // An unavailable contrast counts as p = 1 in the sort and carries
    // no adjusted value itself.
    const mixed = HISTORICAL_FAMILY.map((_, index) => index === 0
      ? unavailable(index)
      : descriptive(index, ratio("1", "1000"), ratio("1", "100")));
    expect(historicalInferenceSchema.safeParse(
      terminal("unavailable", mixed)).success).toBe(true);
  });

  it("refuses an adjustment holm() did not compute", () => {
    const forged = (holm: unknown) => HISTORICAL_FAMILY.map((_, index) =>
      descriptive(index, ratio("1", "1000"),
        index === 0 ? holm : ratio("1", "100")));
    // Below the conservative p, equal to it, and inflated past the
    // running maximum are all adjustments no terminal state reached.
    for (const bad of [ratio("1", "2000"), ratio("1", "1000"), ratio("1", "50")]) {
      expect(historicalInferenceSchema.safeParse(
        terminal("complete", forged(bad))).success).toBe(false);
    }
    const skewed = HISTORICAL_FAMILY.map((_, index) => index === 0
      ? descriptive(index, ratio("1", "10"), ratio("1", "100"))
      : descriptive(index, ratio("1", "1000"), ratio("1", "100")));
    expect(historicalInferenceSchema.safeParse(
      terminal("complete", skewed)).success).toBe(false);
  });

  it("refuses invalid ratios without throwing", () => {
    const bad = HISTORICAL_FAMILY.map((_, index) =>
      descriptive(index, ratio("1", "1000"),
        index === 0 ? ratio("1", "0") : ratio("1", "100")));
    expect(() => historicalInferenceSchema.safeParse(
      terminal("complete", bad))).not.toThrow();
    expect(historicalInferenceSchema.safeParse(
      terminal("complete", bad)).success).toBe(false);
    // Decimal-form text in either component of conservative_p or
    // holm_adjusted_p is refused by the ratio regex; the continuable
    // refinements must not convert it with BigInt and throw.
    // A decimal-form tail ratio reaches tailConsistent's ordering
    // check the same way: ratioAtMost must refuse it, not convert it.
    const badTail = {
      ...terminal("complete", HISTORICAL_FAMILY.map((_, index) =>
        descriptive(index, ratio("1", "1000"), ratio("1", "100")))),
      replicate: 2,
      block: {
        lower: [ratio("1", "1000"), ratio("0.5", "1")],
        upper: [ratio("1", "1000"), ratio("1", "500")],
        exceedances: 0,
      },
      cluster: {
        lower: [ratio("1", "1000"), ratio("1", "500")],
        upper: [ratio("1", "1000"), ratio("1", "500")],
        exceedances: 0,
      },
    };
    expect(() => historicalInferenceSchema.safeParse(badTail)).not.toThrow();
    expect(historicalInferenceSchema.safeParse(badTail).success).toBe(false);
    for (const forged of [ratio("0.5", "1"), ratio("1", "2.0")]) {
      const badConservative = HISTORICAL_FAMILY.map((_, index) =>
        descriptive(index, ratio("1", "1000"), ratio("1", "100")));
      badConservative[0] = { ...badConservative[0], conservative_p: forged };
      expect(() => historicalInferenceSchema.safeParse(
        terminal("complete", badConservative))).not.toThrow();
      expect(historicalInferenceSchema.safeParse(
        terminal("complete", badConservative)).success).toBe(false);
      const badHolm = HISTORICAL_FAMILY.map((_, index) =>
        descriptive(index, ratio("1", "1000"),
          index === 0 ? forged : ratio("1", "100")));
      expect(() => historicalInferenceSchema.safeParse(
        terminal("complete", badHolm))).not.toThrow();
      expect(historicalInferenceSchema.safeParse(
        terminal("complete", badHolm)).success).toBe(false);
    }
  });
});
