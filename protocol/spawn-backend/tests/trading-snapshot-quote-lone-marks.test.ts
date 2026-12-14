import { describe, expect, it } from "vitest";
import {
  FIXTURE_SOURCE,
  paperQuoteObservation,
  paperSnapshot,
} from "../src/trading/contracts";

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    snapshot_id: "snap-1",
    evidence_mode: "fixture" as const,
    source_id: FIXTURE_SOURCE,
    endpoint: "local/replay" as const,
    instrument: {
      chain: "solana:mainnet-beta" as const,
      mint: "mint-spyx",
      issuer_id: "issuer-1",
      instrument_id: "spyx",
    },
    observed_at_ms: 1_700_000_000_000,
    data_cost_usdc_micros: "0",
    retry_count: 0,
    issuer_status: "eligible" as const,
    issuer_evidence_expires_at_ms: 1_700_003_600_000,
    session: {
      status: "regular" as const,
      calendar: "America/New_York" as const,
      verified: true,
      opens_at_ms: 1_699_990_000_000,
      closes_at_ms: 1_700_020_000_000,
    },
    mark: null,
    unavailable_reason: null,
    ...overrides,
  };
}

function makeQuote(overrides: Record<string, unknown> = {}) {
  return {
    quote_id: "quote-1",
    snapshot_id: "snap-1",
    source_id: FIXTURE_SOURCE,
    evidence_mode: "fixture" as const,
    side: "buy" as const,
    stock_raw_units: "1000000",
    gross_usdc_micros: "100000000",
    trading_fee_usdc_micros: "1000",
    execution_fee_usdc_micros: "500",
    observed_at_ms: 1_700_000_000_000,
    available_at_ms: 1_700_000_001_000,
    valid_until_ms: 1_700_000_010_000,
    amount_context: {
      decimals: 6,
      multiplier: { numerator: "1", denominator: "1" },
    },
    adverse_impact_bps: 10,
    round_trip_loss_bps: 20,
    ...overrides,
  };
}

describe("trading snapshot/quote identifier lone combining marks", () => {
  it("rejects a snapshot_id or quote_id made only of lone combining marks", () => {
    // Mn/Me marks with no base character render as nothing of their own,
    // are not Default_Ignorable and survive trim(), so they passed the
    // blank-rendering check while naming no snapshot or quote.
    for (const blank of ["\u0301", "\u20d0", " \u0301 ", "\u0301\u093c"]) {
      expect(
        paperSnapshot.safeParse(makeSnapshot({ snapshot_id: blank })).success,
        `snapshot.snapshot_id ${JSON.stringify(blank)}`,
      ).toBe(false);
      for (const field of ["quote_id", "snapshot_id"] as const) {
        expect(
          paperQuoteObservation.safeParse(makeQuote({ [field]: blank }))
            .success,
          `quote.${field} ${JSON.stringify(blank)}`,
        ).toBe(false);
      }
    }
  });

  it("still accepts combining marks on a visible base, stored unchanged", () => {
    const snapshot = paperSnapshot.safeParse(
      makeSnapshot({ snapshot_id: "cafe\u0301-snap" }),
    );
    expect(snapshot.success).toBe(true);
    if (snapshot.success)
      expect(snapshot.data.snapshot_id).toBe("cafe\u0301-snap");
    const quote = paperQuoteObservation.safeParse(
      makeQuote({ quote_id: "cafe\u0301-quote" }),
    );
    expect(quote.success).toBe(true);
    if (quote.success) expect(quote.data.quote_id).toBe("cafe\u0301-quote");
  });
});
