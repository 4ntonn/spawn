import { describe, expect, it } from "vitest";
import { autonomousAssetSchema } from "../src/trading/autonomous-contracts";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function makeAsset(overrides: Record<string, unknown> = {}) {
  return {
    asset_id: `solana:mainnet-beta:${MINT}`,
    chain: "solana:mainnet-beta" as const,
    mint: MINT,
    token_program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    decimals: 6,
    symbol: "USDC",
    name: "USD Coin",
    kind: "token" as const,
    issuer: null,
    ...overrides,
  };
}

describe("autonomous asset visible symbol and name", () => {
  it("accepts a visible symbol and name", () => {
    expect(autonomousAssetSchema.safeParse(makeAsset()).success).toBe(true);
  });

  it("rejects a blank-rendering symbol or name", () => {
    for (const blank of BLANK) {
      expect(autonomousAssetSchema.safeParse(makeAsset({ symbol: blank })).success).toBe(false);
      expect(autonomousAssetSchema.safeParse(makeAsset({ name: blank })).success).toBe(false);
    }
  });
});
