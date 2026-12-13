import { describe, expect, it } from "vitest";
import { paperInstrument } from "../src/trading/contracts";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function makeInstrument(overrides: Record<string, unknown> = {}) {
  return {
    chain: "solana:mainnet-beta" as const,
    mint: "mint-1",
    issuer_id: "issuer-1",
    instrument_id: "instrument-1",
    ...overrides,
  };
}

describe("paper instrument identifier visibility", () => {
  it("accepts visible identifiers", () => {
    expect(paperInstrument.safeParse(makeInstrument()).success).toBe(true);
  });

  it("rejects a blank-rendering mint, issuer or instrument id", () => {
    for (const blank of BLANK) {
      for (const field of ["mint", "issuer_id", "instrument_id"] as const) {
        expect(
          paperInstrument.safeParse(makeInstrument({ [field]: blank })).success,
        ).toBe(false);
      }
    }
  });
});
