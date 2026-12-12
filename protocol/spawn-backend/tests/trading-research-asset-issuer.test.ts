import { describe, expect, it } from "vitest";
import { researchAssetSchema } from "../src/trading/trusted-research-contracts";

const base = {
  asset_id: "stock-quote", chain: "fixture-chain", genesis: "fixture-genesis",
  mint: "fixture-quote-mint", account_owner: "fixture-token2022",
  token_program: "fixture-token2022", decimals: 6,
};
const issuer = {
  issuer_id: "fixture-issuer", instrument_id: "fixture-stock",
  terms_version: "fixture-terms-v1",
};
const noIssuer = { issuer_id: null, instrument_id: null, terms_version: null };

describe("research asset issuer identity", () => {
  it("accepts the two coherent classifications", () => {
    expect(researchAssetSchema.safeParse({
      ...base, classification: "ordinary", ...noIssuer,
    }).success).toBe(true);
    expect(researchAssetSchema.safeParse({
      ...base, classification: "stock_backed", ...issuer,
    }).success).toBe(true);
  });

  it("rejects a stock-backed asset with no issuer identity to check evidence against", () => {
    // resolveResearchRecords compares the issuer record's fields to the
    // asset's, so null === null would let an "applicable" issuer record
    // with no issuer, instrument, or terms resolve the leg.
    expect(researchAssetSchema.safeParse({
      ...base, classification: "stock_backed", ...noIssuer,
    }).success).toBe(false);
    for (const field of Object.keys(issuer) as (keyof typeof issuer)[]) {
      expect(researchAssetSchema.safeParse({
        ...base, classification: "stock_backed", ...issuer, [field]: null,
      }).success).toBe(false);
    }
  });

  it("rejects an ordinary asset carrying issuer identity", () => {
    expect(researchAssetSchema.safeParse({
      ...base, classification: "ordinary", ...issuer,
    }).success).toBe(false);
    for (const field of Object.keys(issuer) as (keyof typeof issuer)[]) {
      expect(researchAssetSchema.safeParse({
        ...base, classification: "ordinary", ...noIssuer, [field]: issuer[field],
      }).success).toBe(false);
    }
  });
});
