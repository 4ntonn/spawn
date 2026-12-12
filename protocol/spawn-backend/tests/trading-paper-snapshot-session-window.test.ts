import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
  FIXTURE_SOURCE,
  indexAllocationDefinition,
  paperSnapshot,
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
import { openRiskDay } from "../src/trading/policy";

function makeSnapshot(opensAtMs: number, closesAtMs: number) {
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
      opens_at_ms: opensAtMs,
      closes_at_ms: closesAtMs,
    },
    mark: null,
    unavailable_reason: null,
  };
}

describe("paperSnapshot session window ordering", () => {
  it("accepts sessions where closes_at_ms is greater than or equal to opens_at_ms", () => {
    expect(
      paperSnapshot.safeParse(makeSnapshot(1_700_000_000_000, 1_700_023_400_000))
        .success,
    ).toBe(true);
    expect(
      paperSnapshot.safeParse(makeSnapshot(1_700_000_000_000, 1_700_000_000_000))
        .success,
    ).toBe(true);
  });

  it("rejects inverted sessions where closes_at_ms precedes opens_at_ms", () => {
    const parsed = paperSnapshot.safeParse(
      makeSnapshot(1_700_023_400_000, 1_700_000_000_000),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["session", "closes_at_ms"],
            message: "session closes_at_ms must not precede opens_at_ms",
          }),
        ]),
      );
    }
  });

  it("rejects inverted sessions on new admissions while preserving historical settleDecision compatibility", () => {
    const definition = indexAllocationDefinition(INDEX_FIXTURE_INSTRUMENT);
    const portfolio = createPortfolio({
      strategy_id: "strategy_1",
      version: 1,
      definition_hash: hash(definition),
      definition,
    }).state;
    const input = indexFixtureInput(portfolio, "buy");
    input.snapshot.session.opens_at_ms = input.decision_at_ms + 60_000;
    input.snapshot.session.closes_at_ms = input.decision_at_ms;

    expect(() =>
      prepareDecision(portfolio, "attempt_new_inverted", input),
    ).toThrow(/TRADING_COMMAND_INVALID/);

    const historicalAttempt: PaperAttempt = {
      attempt_id: "attempt_legacy_inverted",
      mode: "paper",
      source: "fixture",
      strategy: structuredClone(portfolio.strategy),
      input,
      input_hash: hash(input),
      decision: {
        action: "refuse",
        reason: "SESSION_CLOSED",
        stock_raw_units: "0",
        mark_notional_usdc_micros: "0",
        equity_usdc_micros: portfolio.cash_usdc_micros,
        weight_bps: 0,
      },
      accepted_quote: null,
      reservation: null,
      status: "pending",
      receipt_id: null,
    };

    openRiskDay(portfolio, input.decision_at_ms);
    const settled = settleDecision(portfolio, historicalAttempt);
    expect(settled.receipt.status).toBe("refused");
    expect(settled.attempt.status).toBe("refused");
  });
});
