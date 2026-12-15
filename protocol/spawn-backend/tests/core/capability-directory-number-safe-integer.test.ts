import { describe, expect, it } from "vitest";
import { capabilityQuery } from "../../src/core/capability-directory";

describe("capability directory numeric parameters", () => {
  it("refuses a portfolio count past the safe-integer range", () => {
    expect(
      capabilityQuery(new URLSearchParams("verified_portfolio_count=1"))
        .verified_portfolio_count,
    ).toBe(1);
    expect(
      capabilityQuery(
        new URLSearchParams(
          "verified_portfolio_count=" + Number.MAX_SAFE_INTEGER,
        ),
      ).verified_portfolio_count,
    ).toBe(Number.MAX_SAFE_INTEGER);
    for (const query of [
      "verified_portfolio_count=9007199254740993",
      "min_verified_portfolio_count=9999999999999999",
    ]) {
      expect(() => capabilityQuery(new URLSearchParams(query))).toThrow();
    }
  });
});
