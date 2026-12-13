import { describe, expect, it } from "vitest";
import { assetSchema, recordSchema } from "../src/trading/causal/domain";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];
const asset = {
  chain: "solana:mainnet-beta",
  mint: "mint_1",
  token_program: "token_2022",
  decimals: 6,
  issuer: { issuer_id: "issuer_1", instrument_id: "instrument_1" },
};
const evidence = {
  id: "record_1",
  lineage: "lineage_1",
  parent: null,
  event_at_ms: 1,
  available_at_ms: 1,
  expires_at_ms: 2,
  kind: "evidence" as const,
  asset,
  claim_group: "claim_1",
  source: "source_1",
  text: "visible evidence",
  direction: 1 as const,
  origin: null,
  independence_group: null,
};

describe("causal research identifier visibility", () => {
  it("accepts visible asset identifiers and evidence text", () => {
    expect(assetSchema.safeParse(asset).success).toBe(true);
    expect(recordSchema.safeParse(evidence).success).toBe(true);
  });

  it("refuses a blank-rendering asset identifier or evidence field", () => {
    for (const blank of BLANK) {
      expect(assetSchema.safeParse({ ...asset, chain: blank }).success).toBe(false);
      expect(assetSchema.safeParse({ ...asset, mint: blank }).success).toBe(false);
      expect(
        assetSchema.safeParse({
          ...asset,
          issuer: { issuer_id: blank, instrument_id: "instrument_1" },
        }).success,
      ).toBe(false);
      expect(recordSchema.safeParse({ ...evidence, id: blank }).success).toBe(false);
      expect(recordSchema.safeParse({ ...evidence, text: blank }).success).toBe(false);
    }
  });
});
