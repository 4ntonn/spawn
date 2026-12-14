import { describe, expect, it } from "vitest";
import { LIMITS } from "../src/contracts";

describe("coordinator limits", () => {
  it("cannot be raised through their export", () => {
    expect(Object.isFrozen(LIMITS)).toBe(true);
    expect(() => (LIMITS as { steps: number }).steps = 999).toThrow();
    expect(() =>
      (LIMITS as { total_micro_usd: bigint }).total_micro_usd = 999_000_000n,
    ).toThrow();
    expect(LIMITS.steps).toBe(12);
    expect(LIMITS.total_micro_usd).toBe(1_000_000n);
  });
});
