import { describe, expect, it } from "vitest";
import { registrationSchema } from "../src/trading/causal/domain";

const asset = (mint: string) => ({
  chain: "fixture-chain", mint, token_program: "fixture-program",
  decimals: 6, issuer: null,
});
const registration = () => ({
  schema_version: 1 as const,
  implementation_version: "causal-research.v1" as const,
  dataset_hash: "dataset-hash",
  assets: [asset("mint-base"), asset("mint-quote")],
  estimator: "fixed-trailing-arithmetic-mean.v1" as const,
  fitting: "none" as const,
  trailing_offsets_ms: [1000, 2000],
  mark_max_age_ms: 60000, max_leg_skew_ms: 1000, horizon_ms: 2000,
  embargo_ms: 2000, signal_delay_ms: 1000, initial_quote_raw: "100000000",
  arms: ["sentiment-flow", "quote-residual", "remove-corroboration",
    "delayed-signal"] as const,
  stress: ["fee1-delay500", "fee1-delay2000", "fee2-delay500",
    "fee2-delay2000"] as const,
  splits: [
    { name: "train" as const, start_ms: 0, end_ms: 100000,
      decisions: [10000, 30000] },
    { name: "calibration" as const, start_ms: 104000, end_ms: 204000,
      decisions: [114000] },
    { name: "test" as const, start_ms: 208000, end_ms: 308000,
      decisions: [218000] },
  ],
});
const clone = () =>
  JSON.parse(JSON.stringify(registration())) as ReturnType<typeof registration>;

describe("causal registration schedule", () => {
  it("keeps a registration validate() can run", () => {
    expect(registrationSchema.safeParse(registration()).success).toBe(true);
  });

  it("refuses schedules validate() refuses", () => {
    const renamed = clone();
    renamed.splits[1].name = "train" as never;
    expect(registrationSchema.safeParse(renamed).success).toBe(false);
    const embargo = clone();
    embargo.splits[1].start_ms = 103999;
    expect(registrationSchema.safeParse(embargo).success).toBe(false);
    const horizonTail = clone();
    horizonTail.splits[0].decisions = [98000];
    expect(registrationSchema.safeParse(horizonTail).success).toBe(false);
    const unordered = clone();
    unordered.splits[0].decisions = [30000, 10000];
    expect(registrationSchema.safeParse(unordered).success).toBe(false);
    const duplicated = clone();
    duplicated.trailing_offsets_ms = [1000, 1000];
    expect(registrationSchema.safeParse(duplicated).success).toBe(false);
    const sameAsset = clone();
    sameAsset.assets = [asset("mint-base"), asset("mint-base")];
    expect(registrationSchema.safeParse(sameAsset).success).toBe(false);
  });
});
