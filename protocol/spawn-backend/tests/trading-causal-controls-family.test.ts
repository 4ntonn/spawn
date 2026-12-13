import { describe, expect, it } from "vitest";
import {
  controlsRegistrationSchema, FIXED_REGISTER,
} from "../src/trading/causal/controls-domain";
import { digest } from "../src/trading/causal/domain";

const asset = (mint: string) => ({
  chain: "fixture-chain", mint, token_program: "fixture-program",
  decimals: 6, issuer: null,
});
const registration = () => ({
  schema_version: 1 as const,
  implementation_version: "causal-controls.v2" as const,
  dataset_hash: "dataset-hash",
  assets: [asset("mint-base"), asset("mint-quote")],
  estimator: "fixed-trailing-arithmetic-mean.v1" as const,
  fitting: "none" as const,
  family: "price-residual-controls.v1" as const,
  trailing_offsets_ms: [1000, 2000],
  mark_max_age_ms: 60000, max_leg_skew_ms: 1000, horizon_ms: 2000,
  embargo_ms: 2000, signal_delay_ms: 1000, initial_quote_raw: "100000000",
  arms: ["sentiment-flow", "price-flow-only", "quote-residual",
    "delayed-residual"] as const,
  stress: ["fee1-delay500", "fee1-delay2000", "fee2-delay500",
    "fee2-delay2000"] as const,
  splits: [
    { name: "train" as const, start_ms: 0, end_ms: 100000,
      decisions: [10000] },
    { name: "calibration" as const, start_ms: 104000, end_ms: 204000,
      decisions: [114000] },
    { name: "test" as const, start_ms: 208000, end_ms: 308000,
      decisions: [218000] },
  ],
  shuffle_seed: 1729 as const,
  donor_rule: "strictly-earlier-in-split-semantic-cluster-hash.v1" as const,
  fixed_register_hash: digest(FIXED_REGISTER),
});
const clone = () =>
  JSON.parse(JSON.stringify(registration())) as ReturnType<typeof registration>;

describe("causal controls family", () => {
  it("keeps each family with its own control arm and fitting", () => {
    expect(controlsRegistrationSchema.safeParse(registration()).success)
      .toBe(true);
    const matched = clone();
    matched.family = "training-matched-controls.v1" as never;
    matched.arms = ["sentiment-flow", "price-flow-only", "quote-residual",
      "matched-exposure"] as never;
    matched.fitting = "training-only-static-exposure.v1" as never;
    expect(controlsRegistrationSchema.safeParse(matched).success).toBe(true);
  });

  it("refuses a family wearing another family's control or fitting", () => {
    const wrongArm = clone();
    wrongArm.arms = ["sentiment-flow", "price-flow-only", "quote-residual",
      "matched-exposure"] as never;
    expect(controlsRegistrationSchema.safeParse(wrongArm).success).toBe(false);
    const matchedNoFitting = clone();
    matchedNoFitting.family = "training-matched-controls.v1" as never;
    matchedNoFitting.arms = ["sentiment-flow", "price-flow-only",
      "quote-residual", "matched-exposure"] as never;
    expect(controlsRegistrationSchema.safeParse(matchedNoFitting).success)
      .toBe(false);
    const fittingNoFamily = clone();
    fittingNoFamily.fitting = "training-only-static-exposure.v1" as never;
    expect(controlsRegistrationSchema.safeParse(fittingNoFamily).success)
      .toBe(false);
    const wrongRegister = clone();
    wrongRegister.fixed_register_hash = `sha256:${"0".repeat(64)}`;
    expect(controlsRegistrationSchema.safeParse(wrongRegister).success)
      .toBe(false);
  });
});
