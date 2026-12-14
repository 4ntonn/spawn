import { describe, expect, it } from "vitest";
import { historicalInferenceSchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const ratio = (numerator: string, denominator = "1") => ({ numerator, denominator });
// One sorted sample of integer replicates: at any count the lower tail
// is its smallest 52 and the upper tail its largest 52, sharing the
// overlapping ranks between them.
const seq = (start: number, length = 52) =>
  Array.from({ length }, (_, index) => ratio(String(start + index)));
const tail = (lower: unknown[], upper: unknown[]) => ({
  lower, upper, exceedances: 0,
});
const inference = (replicate: number, block: unknown) => ({
  version: "spawn.historical-inference.v1" as const, registration_hash: HASH,
  cells_hash: HASH, state: "running" as const, contrast_index: 0, replicate,
  rng_state: 1, block, cluster: block, results: [], reason: null,
  qualification: "synthetic_descriptive_only" as const,
  inference_qualification: "unavailable" as const,
  economic_claim: "unavailable" as const, live_execution_available: false as const,
});

describe("historical inference tail overlap", () => {
  it("keeps tails cut from one sorted sample at every regime boundary", () => {
    const small = tail([ratio("1", "10"), ratio("3", "10")],
      [ratio("1", "10"), ratio("3", "10")]);
    expect(historicalInferenceSchema.safeParse(inference(2, small)).success)
      .toBe(true);
    // 52: both windows are the whole sample. 53: 51 shared ranks.
    // 60: 44 shared ranks. 103: one shared rank. 104: disjoint windows.
    for (const [replicate, upperStart] of
      [[52, 1], [53, 2], [60, 9], [103, 52], [104, 53]] as const) {
      expect(historicalInferenceSchema.safeParse(
        inference(replicate, tail(seq(1), seq(upperStart)))).success)
        .toBe(true);
    }
    // Ties at the touching boundary are legitimate at 104.
    const touching = tail(
      Array.from({ length: 52 }, () => ratio("1", "10")),
      Array.from({ length: 52 }, () => ratio("1", "10")));
    expect(historicalInferenceSchema.safeParse(inference(104, touching)).success)
      .toBe(true);
  });

  it("refuses tails that cannot come from the same replicates", () => {
    const disagreeing = tail([ratio("1", "10"), ratio("3", "10")],
      [ratio("1", "10"), ratio("1", "5")]);
    expect(historicalInferenceSchema.safeParse(inference(2, disagreeing)).success)
      .toBe(false);
    // Between the cap and twice it the windows share ranks: separated
    // or inverted tails there are not one sample.
    for (const replicate of [53, 60, 103]) {
      expect(historicalInferenceSchema.safeParse(
        inference(replicate, tail(seq(1), seq(101)))).success).toBe(false);
      const inverted = tail(
        Array.from({ length: 52 }, () => ratio("1", "10")),
        Array.from({ length: 52 }, () => ratio("1", "20")));
      expect(historicalInferenceSchema.safeParse(
        inference(replicate, inverted)).success).toBe(false);
    }
    const stillOverlapping = tail(
      Array.from({ length: 52 }, () => ratio("1", "10")),
      Array.from({ length: 52 }, () => ratio("1", "20")));
    expect(historicalInferenceSchema.safeParse(
      inference(104, stillOverlapping)).success).toBe(false);
  });
});
