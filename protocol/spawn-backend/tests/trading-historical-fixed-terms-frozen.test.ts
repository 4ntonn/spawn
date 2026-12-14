import { describe, expect, it } from "vitest";
import {
  HISTORICAL_ARMS,
  HISTORICAL_FIXED_RISK,
  HISTORICAL_FIXED_SUCCESS,
  HISTORICAL_STRESSES,
} from "../src/trading/historical-evaluation-contracts";

describe("historical fixed arms, stresses, risk and success", () => {
  it("cannot be widened or rewritten through their exports", () => {
    for (const value of [
      HISTORICAL_ARMS,
      HISTORICAL_STRESSES,
      HISTORICAL_STRESSES[0],
      HISTORICAL_FIXED_RISK,
      HISTORICAL_FIXED_RISK.minimum_order_value,
      HISTORICAL_FIXED_SUCCESS,
      HISTORICAL_FIXED_SUCCESS.minimum_mean_effect,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(() =>
      (HISTORICAL_ARMS as unknown as string[]).push("injected-arm"),
    ).toThrow();
    expect(() =>
      (HISTORICAL_FIXED_RISK as { max_position_bps: number }).max_position_bps = 10_000,
    ).toThrow();
    expect(HISTORICAL_ARMS).toHaveLength(6);
    expect(HISTORICAL_STRESSES[1].minimum_delay_ms).toBe(2000);
    expect(HISTORICAL_FIXED_RISK.max_position_bps).toBe(6000);
    expect(HISTORICAL_FIXED_SUCCESS.minimum_coverage_bps).toBe(10000);
  });
});
