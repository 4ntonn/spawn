import { describe, expect, it } from "vitest";
import { datasetSchema } from "../src/trading/causal/domain";

const asset = (mint: string) => ({
  chain: "fixture-chain", mint, token_program: "fixture-program",
  decimals: 6, issuer: null,
});
const ratio = { numerator: "10", denominator: "1" };
const mark = (overrides: Record<string, unknown> = {}) => ({
  id: "mark-1", lineage: "marks", parent: null, event_at_ms: 900,
  available_at_ms: 950, expires_at_ms: 5000, kind: "mark" as const,
  asset: asset("mint-base"), price: ratio, multiplier: ratio,
  ...overrides,
});
const dataset = (records: unknown[]) => ({
  schema_version: 1 as const,
  classification: "authored_synthetic" as const,
  fixture: "fixture-1", source_version: "v1", permissions: "declared",
  assets: [asset("mint-base"), asset("mint-quote")],
  conditions: {
    spread_bps: 10, impact_bps: 10, trading_fee_bps: 10,
    execution_fee_quote_raw: "1", quote_lifetime_ms: 5000,
    stock_session_available: true,
  },
  records,
  execution_tape: [{
    decision_at_ms: 1000, event_at_ms: 1050, available_at_ms: 1100,
    expires_at_ms: 5000, quote_observed_at_ms: 1000,
    quote_expires_at_ms: 5000, stock_evidence_expires_at_ms: 5000,
    execution_available: true, base_price: ratio, quote_price: ratio,
    base_multiplier: ratio, quote_multiplier: ratio, trading_fee_bps: 10,
    execution_fee_quote_raw: "1",
  }],
});
const child = (overrides: Record<string, unknown> = {}) => mark({
  id: "mark-2", parent: "mark-1", event_at_ms: 960, available_at_ms: 990,
  ...overrides,
});

describe("causal dataset lineage chains", () => {
  it("keeps a root and its child in one lineage", () => {
    expect(datasetSchema.safeParse(dataset([mark(), child()])).success)
      .toBe(true);
  });

  it("refuses a second root or a fork in one lineage", () => {
    expect(datasetSchema.safeParse(dataset([
      mark(), mark({ id: "mark-2" }),
    ])).success).toBe(false);
    expect(datasetSchema.safeParse(dataset([
      mark(), child(), child({ id: "mark-3" }),
    ])).success).toBe(false);
  });

  it("refuses a missing, foreign or acausal parent", () => {
    expect(datasetSchema.safeParse(dataset([
      child(),
    ])).success).toBe(false);
    expect(datasetSchema.safeParse(dataset([
      mark(), child({ lineage: "other" }),
    ])).success).toBe(false);
    expect(datasetSchema.safeParse(dataset([
      mark(), child({ asset: asset("mint-quote") }),
    ])).success).toBe(false);
    expect(datasetSchema.safeParse(dataset([
      mark(), child({ available_at_ms: 950 }),
    ])).success).toBe(false);
    expect(datasetSchema.safeParse(dataset([
      mark({ parent: "mark-2" }), child(),
    ])).success).toBe(false);
  });
});
