import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { indexAllocationDefinition } from "../src/trading/contracts";
import {
  INDEX_FIXTURE_INSTRUMENT,
  indexFixtureInput,
} from "../src/trading/fixtures";
import {
  createPortfolio,
  prepareDecision,
  settleDecision,
} from "../src/trading/paper";

const OPEN = Date.parse("2026-10-30T13:30:00.000Z");

function initial() {
  const definition = indexAllocationDefinition(INDEX_FIXTURE_INSTRUMENT);
  return createPortfolio({
    strategy_id: "strategy_1",
    version: 1,
    definition_hash: hash(definition),
    definition,
  }).state;
}

describe("settleDecision risk day binding", () => {
  it("refuses with a typed error when the portfolio has no risk day for the attempt", () => {
    const state = initial();
    const input = indexFixtureInput(state, "buy");
    input.decision_at_ms = OPEN;
    input.snapshot.snapshot_id = "snapshot_" + OPEN;
    input.snapshot.observed_at_ms = OPEN;
    // Issuer evidence expires at the decision instant, so the decision is
    // refused and carries no quote or reservation.
    input.snapshot.issuer_evidence_expires_at_ms = OPEN;
    input.snapshot.session.opens_at_ms = OPEN;
    input.snapshot.session.closes_at_ms = OPEN + 23_400_000;
    input.snapshot.mark!.observed_at_ms = OPEN;
    input.snapshot.mark!.valid_until_ms = OPEN + 60_000;
    input.quote_observations = [];

    const before = JSON.parse(JSON.stringify(state));
    const prepared = prepareDecision(state, "attempt_risk_day", input);
    expect(prepared.attempt.accepted_quote).toBeNull();
    expect(prepared.attempt.reservation).toBeNull();

    // Settling against the pre-decision portfolio (whose risk_days is still
    // empty) is a corrupt pairing: prepareDecision opened the decision risk
    // day on the state it returned. The settle must refuse with a typed
    // DomainError, not crash building the receipt.
    let thrown: unknown;
    try {
      settleDecision(state, prepared.attempt);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DomainError);
    expect((thrown as DomainError).code).toBe("TRADING_RISK_DAY_MISSING");
    expect((thrown as DomainError).status).toBe(500);
    // The refusal happens before the state is advanced: the portfolio
    // handed in is untouched.
    expect(state.as_of_ms).toBe(before.as_of_ms);
    expect(state.revision).toBe(before.revision);
    expect(state).toEqual(before);
  });

  it("refuses with a typed error when the portfolio has no risk_days record", () => {
    const state = initial();
    const input = indexFixtureInput(state, "buy");
    input.decision_at_ms = OPEN;
    input.snapshot.snapshot_id = "snapshot_" + OPEN;
    input.snapshot.observed_at_ms = OPEN;
    input.snapshot.issuer_evidence_expires_at_ms = OPEN;
    input.snapshot.session.opens_at_ms = OPEN;
    input.snapshot.session.closes_at_ms = OPEN + 23_400_000;
    input.snapshot.mark!.observed_at_ms = OPEN;
    input.snapshot.mark!.valid_until_ms = OPEN + 60_000;
    input.quote_observations = [];
    const prepared = prepareDecision(state, "attempt_no_risk_days", input);
    const corrupt = { ...prepared.state } as Record<string, unknown>;
    delete corrupt.risk_days;
    let thrown: unknown;
    try {
      settleDecision(corrupt as never, prepared.attempt);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DomainError);
    expect((thrown as DomainError).code).toBe("TRADING_RISK_DAY_MISSING");
  });

  it("still settles a refused attempt against the prepared state", () => {
    const state = initial();
    const input = indexFixtureInput(state, "buy");
    input.decision_at_ms = OPEN;
    input.snapshot.snapshot_id = "snapshot_" + OPEN;
    input.snapshot.observed_at_ms = OPEN;
    input.snapshot.issuer_evidence_expires_at_ms = OPEN;
    input.snapshot.session.opens_at_ms = OPEN;
    input.snapshot.session.closes_at_ms = OPEN + 23_400_000;
    input.snapshot.mark!.observed_at_ms = OPEN;
    input.snapshot.mark!.valid_until_ms = OPEN + 60_000;
    input.quote_observations = [];

    const prepared = prepareDecision(state, "attempt_risk_day_ok", input);
    const settled = settleDecision(prepared.state, prepared.attempt);
    expect(settled.receipt.status).toBe("refused");
    expect(settled.receipt.risk_day.day).toBe("2026-10-30");
  });
});
