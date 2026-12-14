import { describe, expect, it } from "vitest";
import {
  AUTONOMOUS_STRATEGIES,
  autonomousStrategyId,
} from "../src/trading/autonomous-contracts";

describe("autonomous strategy list", () => {
  it("cannot be widened through its export", () => {
    expect(Object.isFrozen(AUTONOMOUS_STRATEGIES)).toBe(true);
    expect(() =>
      (AUTONOMOUS_STRATEGIES as unknown as string[]).push("injected.v1"),
    ).toThrow();
    expect(autonomousStrategyId.safeParse("sentiment-flow.v1").success).toBe(true);
    expect(autonomousStrategyId.safeParse("injected.v1").success).toBe(false);
  });
});
