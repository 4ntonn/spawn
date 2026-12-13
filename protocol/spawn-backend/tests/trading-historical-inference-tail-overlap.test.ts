import { describe, expect, it } from "vitest";
import { historicalInferenceSchema } from "../src/trading/historical-evaluation-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const ratio = (numerator: string, denominator = "1") => ({ numerator, denominator });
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
  it("keeps identical tails before the cap and disjoint tails after twice it", () => {
    const small = tail([ratio("1", "10"), ratio("3", "10")],
      [ratio("1", "10"), ratio("3", "10")]);
    expect(historicalInferenceSchema.safeParse(inference(2, small)).success)
      .toBe(true);
    const disjoint = tail(
      Array.from({ length: 52 }, () => ratio("1", "10")),
      Array.from({ length: 52 }, () => ratio("1", "5")));
    expect(historicalInferenceSchema.safeParse(inference(104, disjoint)).success)
      .toBe(true);
    // Between the cap and twice it the tails legitimately overlap.
    const overlapping = tail(
      Array.from({ length: 52 }, () => ratio("1", "10")),
      Array.from({ length: 52 }, () => ratio("1", "20")));
    expect(historicalInferenceSchema.safeParse(inference(60, overlapping)).success)
      .toBe(true);
  });

  it("refuses tails that cannot come from the same replicates", () => {
    const disagreeing = tail([ratio("1", "10"), ratio("3", "10")],
      [ratio("1", "10"), ratio("1", "5")]);
    expect(historicalInferenceSchema.safeParse(inference(2, disagreeing)).success)
      .toBe(false);
    const stillOverlapping = tail(
      Array.from({ length: 52 }, () => ratio("1", "10")),
      Array.from({ length: 52 }, () => ratio("1", "20")));
    expect(historicalInferenceSchema.safeParse(
      inference(104, stillOverlapping)).success).toBe(false);
  });
});
