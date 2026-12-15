import { describe, expect, it } from "vitest";
import { DEFAULT_AUTONOMOUS_MANDATE } from "../src/trading/autonomous-contracts";

describe("default autonomous mandate", () => {
  it("cannot be widened through its export", () => {
    expect(Object.isFrozen(DEFAULT_AUTONOMOUS_MANDATE)).toBe(true);
    expect(() => {
      (DEFAULT_AUTONOMOUS_MANDATE as { max_position_bps: number }).max_position_bps =
        10000;
    }).toThrow(TypeError);
    expect(DEFAULT_AUTONOMOUS_MANDATE.max_position_bps).toBe(6000);
  });
});
