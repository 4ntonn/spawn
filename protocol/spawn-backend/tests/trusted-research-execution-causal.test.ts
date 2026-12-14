import { describe, expect, it } from "vitest";
import { researchPayloadSchema } from "../src/trading/trusted-research-contracts";

const ratio = { numerator: "1", denominator: "1" };
function execution() {
  return {
    kind: "execution" as const,
    decision_at_ms: 1000,
    fill_at_ms: 1000,
    price_basis: "currency_per_scaled_unit" as const,
    currency: "USD",
    base_price: ratio,
    quote_price: ratio,
    maximum_base_raw: "100",
    trading_fee_bps: 1,
    native_fee_raw: "1",
    native_asset_id: "native_1",
    native_decimals: 9,
    native_price_basis: "currency_per_raw_unit" as const,
    native_price: ratio,
    spread_bps: 1,
    impact_bps: 1,
    execution_available: true,
    costs: [{ kind: "data" as const, asset_id: "asset_1", amount_raw: "1", price_per_raw_unit: ratio, currency: "USD" }],
  };
}

describe("trusted research execution payload causality", () => {
  it("accepts a fill at or after the decision", () => {
    expect(researchPayloadSchema.safeParse(execution()).success).toBe(true);
    expect(researchPayloadSchema.safeParse({ ...execution(), fill_at_ms: 2000 }).success).toBe(true);
  });

  it("refuses a fill before the decision and repeated cost rows", () => {
    expect(researchPayloadSchema.safeParse({ ...execution(), fill_at_ms: 999 }).success).toBe(false);
    const repeated = execution();
    repeated.costs.push({ ...repeated.costs[0]! });
    expect(researchPayloadSchema.safeParse(repeated).success).toBe(false);
  });

  it("refuses a repeated control extension", () => {
    const controls = {
      kind: "controls" as const,
      asset_id: "asset_1",
      profile: "profile_1",
      mint_authority: null,
      freeze_authority: null,
      transfer_paused: false,
      extensions: ["ext_1", "ext_1"],
      supported: true,
    };
    expect(researchPayloadSchema.safeParse(controls).success).toBe(false);
    expect(researchPayloadSchema.safeParse({ ...controls, extensions: ["ext_1"] }).success).toBe(true);
  });
});
