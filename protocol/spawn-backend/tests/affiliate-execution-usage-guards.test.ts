import { describe, expect, it } from "vitest";
import { affiliateUsage } from "../../src/api/affiliateExecutionSchemas";

const baseUsage = {
  campaign_id: "camp_1",
  accounting: "conservative_quote_commitments" as const,
  max_media_micro_usd: "1000",
  committed_micro_usd: "400",
  remaining_micro_usd: "600",
};

describe("affiliateUsage conservative_quote_commitments accounting guards", () => {
  it("rejects remaining_micro_usd that disagrees with max_media_micro_usd - committed_micro_usd", () => {
    expect(affiliateUsage.safeParse(baseUsage).success).toBe(true);
    expect(
      affiliateUsage.safeParse({
        ...baseUsage,
        committed_micro_usd: "1000",
        remaining_micro_usd: "0",
      }).success,
    ).toBe(true);

    const overReported = affiliateUsage.safeParse({
      ...baseUsage,
      remaining_micro_usd: "999",
    });
    expect(overReported.success).toBe(false);
    if (!overReported.success) {
      expect(overReported.error.issues[0]?.path).toEqual([
        "remaining_micro_usd",
      ]);
    }

    const underReported = affiliateUsage.safeParse({
      ...baseUsage,
      remaining_micro_usd: "100",
    });
    expect(underReported.success).toBe(false);
  });

  it("requires remaining_micro_usd to be 0 when committed_micro_usd exceeds max_media_micro_usd", () => {
    expect(
      affiliateUsage.safeParse({
        ...baseUsage,
        max_media_micro_usd: "1000",
        committed_micro_usd: "1500",
        remaining_micro_usd: "0",
      }).success,
    ).toBe(true);

    const nonZeroWhenOver = affiliateUsage.safeParse({
      ...baseUsage,
      max_media_micro_usd: "1000",
      committed_micro_usd: "1500",
      remaining_micro_usd: "100",
    });
    expect(nonZeroWhenOver.success).toBe(false);
    if (!nonZeroWhenOver.success) {
      expect(nonZeroWhenOver.error.issues[0]?.path).toEqual([
        "remaining_micro_usd",
      ]);
    }
  });

  it("returns success: false without throwing on malformed amount strings", () => {
    for (const bad of ["abc", "1.5", "-10", ""]) {
      expect(
        affiliateUsage.safeParse({ ...baseUsage, max_media_micro_usd: bad })
          .success,
      ).toBe(false);
      expect(
        affiliateUsage.safeParse({ ...baseUsage, committed_micro_usd: bad })
          .success,
      ).toBe(false);
      expect(
        affiliateUsage.safeParse({ ...baseUsage, remaining_micro_usd: bad })
          .success,
      ).toBe(false);
    }
  });
});
