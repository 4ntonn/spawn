import { describe, expect, it } from "vitest";
import { bullHireChains } from "../src/external-work/bull-hire";

describe("bull hire chain pins", () => {
  it("cannot be rewritten through the export", () => {
    expect(Object.isFrozen(bullHireChains)).toBe(true);
    for (const pin of Object.values(bullHireChains)) {
      expect(Object.isFrozen(pin)).toBe(true);
    }
    expect(() => {
      (bullHireChains.base as { token: string }).token =
        "0x0000000000000000000000000000000000000001";
    }).toThrow(TypeError);
    expect(() => {
      (bullHireChains as Record<string, unknown>).evil = bullHireChains.base;
    }).toThrow(TypeError);
    expect(bullHireChains.base.token).toBe(
      "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    );
    expect(Object.keys(bullHireChains)).toEqual([
      "base",
      "arc",
      "elysium",
      "robinhood",
      "solana",
    ]);
  });
});
