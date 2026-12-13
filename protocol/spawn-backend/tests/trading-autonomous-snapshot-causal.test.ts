import { describe, expect, it } from "vitest";
import {
  autonomousExecutionObservationSchema,
  autonomousSnapshotSchema,
} from "../src/trading/autonomous-contracts";

const hash = "sha256:" + "c".repeat(64);
const mark = (asset_id: string) => ({
  asset_id,
  observed_at_ms: 900,
  available_at_ms: 950,
  expires_at_ms: 5000,
  price_usdc_micros_per_scaled_unit: { numerator: "10", denominator: "1" },
  multiplier: { numerator: "1", denominator: "1" },
});
const snapshot = () => ({
  schema_version: 1 as const,
  evidence_mode: "synthetic_fixture" as const,
  event_id: "event-1",
  source_id: "source-1",
  source_hash: hash,
  market_id: "market-1",
  market_version_hash: hash,
  event_at_ms: 900,
  available_at_ms: 950,
  decision_at_ms: 1000,
  base_mark: mark("base-asset"),
  quote_mark: mark("quote-asset"),
  signal_observed_at_ms: 900,
  signal_available_at_ms: 950,
  signal_expires_at_ms: 5000,
  sentiment_bps: 100,
  flow_bps: 100,
  independent_sources: 3,
  liquidity_bps: 6000,
  quote_normalized_residual_bps: 0,
  spread_bps: 10,
  impact_bps: 10,
  route_available: true,
  execution_available: true,
  quote_observed_at_ms: 950,
  quote_expires_at_ms: 5000,
  trading_fee_bps: 10,
  execution_fee_quote_raw: "1",
  stock_session_available: true,
  stock_evidence_expires_at_ms: 5000,
  fixture_model_agreement: true,
  data_cost_usdc_micros: "0",
});

describe("autonomous snapshot causal ordering", () => {
  it("accepts a snapshot whose inputs are available by decision time", () => {
    expect(autonomousSnapshotSchema.safeParse(snapshot()).success).toBe(true);
  });

  it("rejects a decision made before the snapshot is available", () => {
    const value = snapshot();
    value.available_at_ms = value.decision_at_ms + 1;
    expect(autonomousSnapshotSchema.safeParse(value).success).toBe(false);
  });

  it("rejects a signal that only becomes available after the decision", () => {
    const value = snapshot();
    value.signal_available_at_ms = value.decision_at_ms + 1;
    expect(autonomousSnapshotSchema.safeParse(value).success).toBe(false);
  });

  it("rejects a mark that only becomes available after the decision", () => {
    const value = snapshot();
    value.base_mark = { ...value.base_mark, available_at_ms: 1001 };
    expect(autonomousSnapshotSchema.safeParse(value).success).toBe(false);
  });

  it("rejects a quote that was only observed after the decision", () => {
    const value = snapshot();
    value.quote_observed_at_ms = value.decision_at_ms + 1;
    value.quote_expires_at_ms = value.quote_observed_at_ms + 1000;
    expect(autonomousSnapshotSchema.safeParse(value).success).toBe(false);
  });

  it("rejects base and quote marks naming the same asset", () => {
    const value = snapshot();
    value.quote_mark = mark("base-asset");
    expect(autonomousSnapshotSchema.safeParse(value).success).toBe(false);
  });

  it("keeps the execution observation projection parseable", () => {
    const {
      decision_at_ms: _decision,
      signal_observed_at_ms: _signalObserved,
      signal_available_at_ms: _signalAvailable,
      signal_expires_at_ms: _signalExpires,
      sentiment_bps: _sentiment,
      flow_bps: _flow,
      independent_sources: _sources,
      liquidity_bps: _liquidity,
      quote_normalized_residual_bps: _residual,
      fixture_model_agreement: _agreement,
      data_cost_usdc_micros: _cost,
      ...execution
    } = snapshot();
    expect(
      autonomousExecutionObservationSchema.safeParse(execution).success,
    ).toBe(true);
  });
});
