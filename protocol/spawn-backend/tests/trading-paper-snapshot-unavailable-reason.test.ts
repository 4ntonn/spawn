import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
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

function portfolio() {
  const definition = indexAllocationDefinition(INDEX_FIXTURE_INSTRUMENT);
  return createPortfolio({
    strategy_id: "strategy_1",
    version: 1,
    definition_hash: hash(definition),
    definition,
  }).state;
}

describe("paperSnapshot unavailable_reason", () => {
  it("refuses a fresh snapshot that carries a mark and an unavailable reason", () => {
    const state = portfolio();
    const input = indexFixtureInput(state, "buy");
    expect(input.snapshot.mark).not.toBeNull();
    input.snapshot.unavailable_reason = "FIXTURE_DATA_UNAVAILABLE";

    const parsed = paperSnapshot.safeParse(input.snapshot);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["unavailable_reason"] }),
        ]),
      );
    }
    expect(() =>
      prepareDecision(state, "attempt_mark_and_unavailable", input),
    ).toThrow(/TRADING_COMMAND_INVALID/);
  });

  it("keeps the consistent spellings: mark without a reason, no mark with or without one", () => {
    const state = portfolio();
    const withMark = indexFixtureInput(state, "buy").snapshot;
    expect(paperSnapshot.safeParse(withMark).success).toBe(true);

    const unavailable = indexFixtureInput(state, "unavailable").snapshot;
    expect(unavailable.mark).toBeNull();
    expect(paperSnapshot.safeParse(unavailable).success).toBe(true);
    expect(
      paperSnapshot.safeParse({ ...unavailable, unavailable_reason: null })
        .success,
    ).toBe(true);
  });

  it("refuses an unavailable reason that names nothing", () => {
    const state = portfolio();
    const unavailable = indexFixtureInput(state, "unavailable").snapshot;
    for (const reason of ["", "   ", "​", "⠀"]) {
      expect(
        paperSnapshot.safeParse({ ...unavailable, unavailable_reason: reason })
          .success,
      ).toBe(false);
    }
  });

  it("preserves historical settleDecision compatibility for a retained contradictory snapshot", () => {
    const state = portfolio();
    const input = indexFixtureInput(state, "buy");
    input.snapshot.unavailable_reason = "FIXTURE_DATA_UNAVAILABLE";
    const historicalAttempt: PaperAttempt = {
      attempt_id: "attempt_legacy_unavailable_reason",
      mode: "paper",
      source: "fixture",
      strategy: structuredClone(state.strategy),
      input,
      input_hash: hash(input),
      decision: {
        action: "refuse",
        reason: "MARK_UNAVAILABLE_OR_EXPIRED",
        stock_raw_units: "0",
        mark_notional_usdc_micros: "0",
        equity_usdc_micros: state.cash_usdc_micros,
        weight_bps: 0,
      },
      accepted_quote: null,
      reservation: null,
      status: "pending",
      receipt_id: null,
  };

    openRiskDay(state, input.decision_at_ms);
    const settled = settleDecision(state, historicalAttempt);
    expect(settled.receipt.status).toBe("refused");
    expect(settled.attempt.status).toBe("refused");
  });
});
