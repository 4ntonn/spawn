import { describe, expect, it } from "vitest";
import { stockExecutableTokenPriceSchema } from "../src/stock-assets/contracts";

const STOCK_MINT = "So11111111111111111111111111111111111111112";
const QUOTE_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function makeExecutablePrice(quoteAssetMint: string) {
  return {
    kind: "executable_token" as const,
    identity: {
      chain: "solana:mainnet-beta" as const,
      mint: STOCK_MINT,
      issuer_id: "issuer-1",
      instrument_id: "spyx",
    },
    quote_asset_mint: quoteAssetMint,
    price_basis: "quote_base_units_per_scaled_unit" as const,
    price: {
      numerator: "500000000",
      denominator: "1000000",
    },
    side: "buy" as const,
    for_input_raw: "1000000",
    minimum_output_raw: "2000",
    quote_id: "quote-1",
    observed_at_ms: 1_700_000_000_000,
    expires_at_ms: 1_700_000_060_000,
    evidence_ref: "ref-1",
  };
}

describe("stockExecutableTokenPriceSchema quote_asset_mint distinctness", () => {
  it("accepts executable token prices quoted in a distinct mint", () => {
    expect(
      stockExecutableTokenPriceSchema.safeParse(makeExecutablePrice(QUOTE_MINT))
        .success,
    ).toBe(true);
  });

  it("rejects executable token prices where quote_asset_mint equals identity.mint", () => {
    const parsed = stockExecutableTokenPriceSchema.safeParse(
      makeExecutablePrice(STOCK_MINT),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["quote_asset_mint"],
            message: "quote_asset_mint must differ from identity.mint",
          }),
        ]),
      );
    }
  });
});
