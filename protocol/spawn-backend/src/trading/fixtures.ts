import { hash } from "../common";
import { SPYX_CANDIDATE } from "../stock-assets/xstocks";
import {
  FIXTURE_SOURCE,
  type PaperPortfolio,
  type PaperQuoteObservation,
  type PaperReplayCommand,
  type PaperSnapshot,
} from "./contracts";
import { copy } from "./paper";
import { ceilRatio, decide, markedValue, openRiskDay } from "./policy";

export const INDEX_FIXTURE_INSTRUMENT = SPYX_CANDIDATE.identity;
export const FIXTURE_SCENARIOS = [
  "buy",
  "allocate",
  "hold",
  "sell",
  "unavailable",
  "stale-mark",
  "no-route",
] as const;
export type FixtureScenario = (typeof FIXTURE_SCENARIOS)[number];
// Fixed historical local data. These are deliberately not current market observations or live admission evidence.
const FRIDAY_OPEN = Date.parse("2026-10-30T13:30:00.000Z");
const MONDAY_OPEN = Date.parse("2026-11-02T14:30:00.000Z");
const scenarios = {
  buy: { at: FRIDAY_OPEN, price: "500000000", open: FRIDAY_OPEN },
  allocate: {
    at: FRIDAY_OPEN + 1_800_000,
    price: "500000000",
    open: FRIDAY_OPEN,
  },
  hold: { at: FRIDAY_OPEN + 3_600_000, price: "500000000", open: FRIDAY_OPEN },
  sell: { at: MONDAY_OPEN, price: "800000000", open: MONDAY_OPEN },
  unavailable: { at: MONDAY_OPEN + 1_800_000, price: null, open: MONDAY_OPEN },
  "stale-mark": {
    at: MONDAY_OPEN + 3_600_000,
    price: "800000000",
    open: MONDAY_OPEN,
  },
  "no-route": {
    at: MONDAY_OPEN + 5_400_000,
    price: "1600000000",
    open: MONDAY_OPEN,
  },
};
export function indexFixtureInput(
  state: PaperPortfolio,
  scenario: FixtureScenario,
): PaperReplayCommand {
  const spec = scenarios[scenario];
  const snapshot: PaperSnapshot = {
    snapshot_id: `index-fixture-v1-${scenario}`,
    evidence_mode: "fixture",
    source_id: FIXTURE_SOURCE,
    endpoint: "local/replay",
    instrument: INDEX_FIXTURE_INSTRUMENT,
    observed_at_ms: spec.at,
    data_cost_usdc_micros: "0",
    retry_count: 0,
    issuer_status: "eligible",
    issuer_evidence_expires_at_ms: spec.at + 60_000,
    session: {
      status: "regular",
      verified: true,
      calendar: "America/New_York",
      opens_at_ms: spec.open,
      closes_at_ms: spec.open + 23_400_000,
    },
    mark: spec.price
      ? {
          source_id: FIXTURE_SOURCE,
          observed_at_ms: spec.at,
          valid_until_ms: spec.at + 60_000,
          price_usdc_micros_per_scaled_unit: {
            numerator: spec.price,
            denominator: "1",
          },
          // Fixture decimals and multiplier; catalogue metadata is never treated as trusted mint evidence.
          amount_context: {
            decimals: 8,
            multiplier: { numerator: "1", denominator: "1" },
          },
        }
      : null,
    unavailable_reason: spec.price ? null : "FIXTURE_DATA_UNAVAILABLE",
  };
  if (scenario === "stale-mark" && snapshot.mark) {
    snapshot.mark.observed_at_ms = spec.at - 60_001;
    snapshot.mark.valid_until_ms = spec.at - 1;
  }
  const input: PaperReplayCommand = {
    expected_strategy_version: state.strategy.version,
    decision_at_ms: spec.at,
    snapshot,
    quote_observations: [],
  };
  const preview = copy(state);
  openRiskDay(preview, spec.at);
  const decision = decide(preview, input);
  if (
    scenario !== "no-route" &&
    snapshot.mark &&
    (decision.action === "buy" || decision.action === "sell")
  ) {
    const quote: PaperQuoteObservation = {
      quote_id:
        "fixture_quote_" +
        hash({
          snapshot: snapshot.snapshot_id,
          raw: decision.stock_raw_units,
          side: decision.action,
        }).slice(7, 31),
      snapshot_id: snapshot.snapshot_id,
      source_id: FIXTURE_SOURCE,
      evidence_mode: "fixture",
      side: decision.action,
      stock_raw_units: decision.stock_raw_units,
      gross_usdc_micros: ceilRatio(
        markedValue(decision.stock_raw_units, snapshot.mark),
      ).toString(),
      trading_fee_usdc_micros: "0",
      execution_fee_usdc_micros: "0",
      observed_at_ms: spec.at,
      available_at_ms: spec.at,
      valid_until_ms: spec.at + 10_000,
      amount_context: copy(snapshot.mark.amount_context),
      adverse_impact_bps: 0,
      round_trip_loss_bps: 0,
    };
    input.quote_observations = [
      quote,
      {
        ...quote,
        quote_id: quote.quote_id + "_observed",
        observed_at_ms:
          spec.at + state.strategy.definition.simulation_latency_ms,
        available_at_ms:
          spec.at + state.strategy.definition.simulation_latency_ms,
      },
    ];
  }
  return input;
}
