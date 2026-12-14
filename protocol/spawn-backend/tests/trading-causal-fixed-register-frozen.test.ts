import { describe, expect, it } from "vitest";
import { FIXED_REGISTER } from "../src/trading/causal/controls-domain";

describe("causal fixed register", () => {
  it("cannot be rewritten through its export", () => {
    for (const value of [
      FIXED_REGISTER,
      FIXED_REGISTER.source_universe,
      FIXED_REGISTER.sentiment_flow,
      FIXED_REGISTER.price_flow,
      FIXED_REGISTER.quote_residual,
      FIXED_REGISTER.risk,
      FIXED_REGISTER.risk.simulation_latency_ms,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(() =>
      (FIXED_REGISTER.sentiment_flow as { entry_sentiment_bps: number }).entry_sentiment_bps = 1,
    ).toThrow();
    expect(() =>
      (FIXED_REGISTER.source_universe as unknown as string[]).push("source-3"),
    ).toThrow();
    expect(FIXED_REGISTER.sentiment_flow.entry_sentiment_bps).toBe(4000);
    expect(FIXED_REGISTER.source_universe).toHaveLength(3);
  });
});
