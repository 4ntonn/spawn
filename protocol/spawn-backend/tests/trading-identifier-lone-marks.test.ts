import { describe, expect, it } from "vitest";
import { paperInstrument } from "../src/trading/contracts";

function makeInstrument(overrides: Record<string, unknown> = {}) {
  return {
    chain: "solana:mainnet-beta" as const,
    mint: "Mint111",
    issuer_id: "issuer-1",
    instrument_id: "instrument-1",
    ...overrides,
  };
}

describe("trading identifier lone combining marks", () => {
  it("rejects an identifier made only of lone combining marks", () => {
    // Mn/Me marks with no base character render as nothing of their own,
    // are not Default_Ignorable and survive trim(), so they passed the
    // visible-text check while naming no mint, issuer or instrument.
    for (const blank of ["\u0301", "\u20d0", " \u0301 ", "\u0301\u093c"]) {
      for (const field of ["mint", "issuer_id", "instrument_id"] as const) {
        expect(
          paperInstrument.safeParse(makeInstrument({ [field]: blank })).success,
          `${field} ${JSON.stringify(blank)}`,
        ).toBe(false);
      }
    }
  });

  it("still accepts combining marks on a visible base, stored unchanged", () => {
    const parsed = paperInstrument.safeParse(
      makeInstrument({ issuer_id: "cafe\u0301-issuer" }),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.issuer_id).toBe("cafe\u0301-issuer");
  });
});
