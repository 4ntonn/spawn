import { describe, expect, it } from "vitest";
import {
  controlsRegistrationSchema, FIXED_REGISTER, validateControls,
} from "../src/trading/causal/controls-domain";
import { datasetSchema, digest } from "../src/trading/causal/domain";

const asset = (mint: string) => ({
  chain: "fixture-chain", mint, token_program: "fixture-program",
  decimals: 6, issuer: null,
});
const ratio = { numerator: "10", denominator: "1" };
const dataset = (permissions: string) => datasetSchema.parse({
  schema_version: 1,
  classification: "authored_synthetic",
  fixture: "fixture-1", source_version: "v1", permissions,
  assets: [asset("mint-base"), asset("mint-quote")],
  conditions: {
    spread_bps: 10, impact_bps: 10, trading_fee_bps: 10,
    execution_fee_quote_raw: "1", quote_lifetime_ms: 5000,
    stock_session_available: true,
  },
  records: [{
    id: "mark-1", lineage: "marks", parent: null, event_at_ms: 900,
    available_at_ms: 950, expires_at_ms: 5000, kind: "mark",
    asset: asset("mint-base"), price: ratio, multiplier: ratio,
  }],
  execution_tape: [{
    decision_at_ms: 1000, event_at_ms: 1050, available_at_ms: 1100,
    expires_at_ms: 5000, quote_observed_at_ms: 1000,
    quote_expires_at_ms: 5000, stock_evidence_expires_at_ms: 5000,
    execution_available: true, base_price: ratio, quote_price: ratio,
    base_multiplier: ratio, quote_multiplier: ratio, trading_fee_bps: 10,
    execution_fee_quote_raw: "1",
  }],
});
const registration = (d: ReturnType<typeof dataset>) =>
  controlsRegistrationSchema.parse({
    schema_version: 1,
    implementation_version: "causal-controls.v2",
    dataset_hash: digest(d),
    assets: d.assets,
    estimator: "fixed-trailing-arithmetic-mean.v1",
    fitting: "none",
    family: "price-residual-controls.v1",
    trailing_offsets_ms: [1000, 2000],
    mark_max_age_ms: 60000, max_leg_skew_ms: 1000, horizon_ms: 2000,
    embargo_ms: 2000, signal_delay_ms: 1000, initial_quote_raw: "100000000",
    arms: ["sentiment-flow", "price-flow-only", "quote-residual",
      "delayed-residual"],
    stress: ["fee1-delay500", "fee1-delay2000", "fee2-delay500",
      "fee2-delay2000"],
    splits: [
      { name: "train", start_ms: 0, end_ms: 100000, decisions: [10000] },
      { name: "calibration", start_ms: 104000, end_ms: 204000,
        decisions: [114000] },
      { name: "test", start_ms: 208000, end_ms: 308000,
        decisions: [218000] },
    ],
    shuffle_seed: 1729,
    donor_rule: "strictly-earlier-in-split-semantic-cluster-hash.v1",
    fixed_register_hash: digest(FIXED_REGISTER),
  });

describe("causal controls declared permission", () => {
  it("accepts a visible permission declaration", () => {
    const d = dataset("declared for research use");
    expect(() => validateControls(d, registration(d))).not.toThrow();
  });

  it("refuses a declaration that renders as nothing", () => {
    for (const blank of ["", "   ", "\u200b", "\u2800", "\u0085",
      "\u0007", "\uFFF9", "\u{13430}", "\u0301", "\u20d0",
      "\u06dd", "\u0890"]) {
      const d = dataset(blank);
      expect(() => validateControls(d, registration(d)))
        .toThrow("DECLARED_PERMISSION_REQUIRED");
    }
  });
});
