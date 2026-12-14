import { describe, expect, it } from "vitest";
import { autonomousSnapshotSchema } from "../src/trading/autonomous-contracts";

const hash = "sha256:" + "c".repeat(64);
const snapshot = (overrides: Record<string, unknown> = {}) => ({
  schema_version: 1 as const,
  evidence_mode: "synthetic_fixture" as const,
  event_id: "event-1", source_id: "source-1", source_hash: hash,
  market_id: "market-1", market_version_hash: hash,
  event_at_ms: 900, available_at_ms: 950, decision_at_ms: 1000,
  base_mark: null, quote_mark: null,
  signal_observed_at_ms: 900, signal_available_at_ms: 950,
  signal_expires_at_ms: 5000,
  sentiment_bps: 100, flow_bps: 100, independent_sources: 3,
  liquidity_bps: 6000, quote_normalized_residual_bps: 0,
  spread_bps: 10, impact_bps: 10,
  route_available: true, execution_available: true,
  quote_observed_at_ms: 950, quote_expires_at_ms: 5000,
  trading_fee_bps: 10, execution_fee_quote_raw: "1",
  stock_session_available: true, stock_evidence_expires_at_ms: 5000,
  fixture_model_agreement: true, data_cost_usdc_micros: "0",
  ...overrides,
});

describe("autonomous snapshot signal window", () => {
  it("keeps a live signal, and a stale one that expired after availability", () => {
    expect(autonomousSnapshotSchema.safeParse(snapshot()).success).toBe(true);
    // Expired before the decision but after it became available: stale,
    // representable for downstream refusal.
    expect(autonomousSnapshotSchema.safeParse(snapshot({
      signal_expires_at_ms: 975,
    })).success).toBe(true);
  });

  it("refuses a signal expiring at or before it becomes available", () => {
    expect(autonomousSnapshotSchema.safeParse(snapshot({
      signal_expires_at_ms: 950,
    })).success).toBe(false);
    expect(autonomousSnapshotSchema.safeParse(snapshot({
      signal_expires_at_ms: 900,
    })).success).toBe(false);
  });
});
