import { describe, expect, it } from "vitest";
import { LIMITS } from "../src/trading/causal/domain";

describe("causal research limits", () => {
  it("cannot be raised through their export", () => {
    expect(Object.isFrozen(LIMITS)).toBe(true);
    expect(() => (LIMITS as { bytes: number }).bytes = 1_000_000_000_000).toThrow();
    expect(() =>
      (LIMITS as { derivationWork: number }).derivationWork = 1_000_000_000,
    ).toThrow();
    expect(LIMITS.bytes).toBe(16 * 1024 * 1024);
    expect(LIMITS.derivationWork).toBe(20000000);
  });
});
