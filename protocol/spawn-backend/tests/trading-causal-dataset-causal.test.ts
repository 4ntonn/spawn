import { describe, expect, it } from "vitest";
import { datasetSchema } from "../src/trading/causal/domain";

const asset = (mint: string) => ({
  chain: "fixture-chain", mint, token_program: "fixture-program",
  decimals: 6, issuer: null,
});
const ratio = { numerator: "10", denominator: "1" };
const dataset = () => ({
  schema_version: 1 as const,
  classification: "authored_synthetic" as const,
  fixture: "fixture-1", source_version: "v1", permissions: "declared",
  assets: [asset("mint-base"), asset("mint-quote")],
  conditions: {
    spread_bps: 10, impact_bps: 10, trading_fee_bps: 10,
    execution_fee_quote_raw: "1", quote_lifetime_ms: 5000,
    stock_session_available: true,
  },
  records: [{
    id: "mark-1", lineage: "marks", parent: null, event_at_ms: 900,
    available_at_ms: 950, expires_at_ms: 5000, kind: "mark" as const,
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
const clone = () =>
  JSON.parse(JSON.stringify(dataset())) as ReturnType<typeof dataset>;

describe("causal dataset causality and identity", () => {
  it("keeps a dataset validate() can read", () => {
    expect(datasetSchema.safeParse(dataset()).success).toBe(true);
  });

  it("refuses acausal records and tape entries", () => {
    const early = clone();
    early.records[0].available_at_ms = 899;
    expect(datasetSchema.safeParse(early).success).toBe(false);
    const expired = clone();
    expired.records[0].expires_at_ms = 950;
    expect(datasetSchema.safeParse(expired).success).toBe(false);
    const foreign = clone();
    foreign.records[0].asset = asset("mint-foreign");
    expect(datasetSchema.safeParse(foreign).success).toBe(false);
    const duplicated = clone();
    duplicated.records.push({ ...duplicated.records[0] });
    expect(datasetSchema.safeParse(duplicated).success).toBe(false);
    const sameAsset = clone();
    sameAsset.assets = [asset("mint-base"), asset("mint-base")];
    expect(datasetSchema.safeParse(sameAsset).success).toBe(false);
    const tapeEarly = clone();
    tapeEarly.execution_tape[0].available_at_ms = 1000;
    expect(datasetSchema.safeParse(tapeEarly).success).toBe(false);
    const quoteDead = clone();
    quoteDead.execution_tape[0].quote_expires_at_ms = 1000;
    expect(datasetSchema.safeParse(quoteDead).success).toBe(false);
    const tapeDuplicated = clone();
    tapeDuplicated.execution_tape.push({ ...tapeDuplicated.execution_tape[0] });
    expect(datasetSchema.safeParse(tapeDuplicated).success).toBe(false);
  });
});
