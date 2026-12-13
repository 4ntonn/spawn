import { describe, expect, it } from "vitest";
import { autonomousExecutionObservationSchema } from "../src/trading/autonomous-contracts";

const hash = "sha256:" + "c".repeat(64);
const mark = (asset_id: string) => ({
  asset_id, observed_at_ms: 900, available_at_ms: 950, expires_at_ms: 5000,
  price_usdc_micros_per_scaled_unit: { numerator: "10", denominator: "1" },
  multiplier: { numerator: "1", denominator: "1" },
});
const observation = (overrides: Record<string, unknown> = {}) => ({
  schema_version: 1 as const, evidence_mode: "synthetic_fixture" as const,
  event_id: "event-1", source_id: "source-1", source_hash: hash,
  market_id: "market-1", market_version_hash: hash,
  event_at_ms: 900, available_at_ms: 950,
  base_mark: mark("base-asset"), quote_mark: mark("quote-asset"),
  spread_bps: 10, impact_bps: 10, route_available: true,
  execution_available: true, quote_observed_at_ms: 950,
  quote_expires_at_ms: 5000, trading_fee_bps: 10,
  execution_fee_quote_raw: "1", stock_session_available: true,
  stock_evidence_expires_at_ms: 5000,
  ...overrides,
});

describe("autonomous execution observation causality", () => {
  it("keeps a causal execution observation", () => {
    expect(autonomousExecutionObservationSchema.safeParse(observation()).success).toBe(true);
    expect(autonomousExecutionObservationSchema.safeParse(observation({
      base_mark: null, quote_mark: null,
    })).success).toBe(true);
  });

  it("refuses an observation available before its event", () => {
    expect(autonomousExecutionObservationSchema.safeParse(observation({
      available_at_ms: 899,
    })).success).toBe(false);
  });

  it("refuses both marks naming one asset", () => {
    expect(autonomousExecutionObservationSchema.safeParse(observation({
      quote_mark: mark("base-asset"),
    })).success).toBe(false);
  });

  it("refuses a quote that expires before it was observed", () => {
    expect(autonomousExecutionObservationSchema.safeParse(observation({
      quote_expires_at_ms: 950,
    })).success).toBe(false);
  });
});
