import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
  FIXTURE_SOURCE,
  indexAllocationDefinition,
  paperReplayCommand,
  type PaperAttempt,
} from "../src/trading/contracts";
import {
  INDEX_FIXTURE_INSTRUMENT,
  indexFixtureInput,
} from "../src/trading/fixtures";
import {
  createPortfolio,
  prepareDecision,
  settleDecision,
} from "../src/trading/paper";

function makeReplayCommand(quoteSnapshotId: string) {
  return {
    expected_strategy_version: 1,
    decision_at_ms: 1_700_000_005_000,
    snapshot: {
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
    },
    quote_observations: [
      {
        quote_id: "quote-1",
        snapshot_id: quoteSnapshotId,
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
      },
    ],
  };
}

describe("paperReplayCommand snapshot_id binding", () => {
  it("accepts quote observations bound to the replay snapshot", () => {
    expect(paperReplayCommand.safeParse(makeReplayCommand("snap-1")).success).toBe(
      true,
    );
  });

  it("rejects quote observations whose snapshot_id differs from snapshot.snapshot_id", () => {
    const parsed = paperReplayCommand.safeParse(makeReplayCommand("snap-other"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["quote_observations"],
            message:
              "quote_observations snapshot_id must match snapshot.snapshot_id",
          }),
        ]),
      );
    }
  });

  it("rejects mismatched quote snapshot_id on new admissions while preserving historical settleDecision settlement", () => {
    const definition = indexAllocationDefinition(INDEX_FIXTURE_INSTRUMENT);
    const portfolio = createPortfolio({
      strategy_id: "strategy_1",
      version: 1,
      definition_hash: hash(definition),
      definition,
    }).state;
    const validInput = indexFixtureInput(portfolio, "buy");
    const prepared = prepareDecision(portfolio, "attempt_legacy_mix", validInput);
    expect(prepared.attempt.reservation).not.toBeNull();

    const extraForeignQuote = {
      ...validInput.quote_observations[0],
      quote_id: "quote_foreign_snapshot",
      snapshot_id: "snap_unrelated",
    };
    const mixedInput = {
      ...structuredClone(validInput),
      quote_observations: [...validInput.quote_observations, extraForeignQuote],
    };

    expect(() =>
      prepareDecision(portfolio, "attempt_new_mix", mixedInput),
    ).toThrow(/TRADING_COMMAND_INVALID/);

    const legacyAttempt: PaperAttempt = {
      ...structuredClone(prepared.attempt),
      input: mixedInput,
      input_hash: hash(mixedInput),
    };
    const settled = settleDecision(prepared.state, legacyAttempt);
    expect(settled.receipt.status).toBe("filled");
    expect(Object.keys(settled.state.reservations)).toHaveLength(0);
  });
});
