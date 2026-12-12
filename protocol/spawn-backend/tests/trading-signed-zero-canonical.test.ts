import { describe, expect, it } from "vitest";
import {
  historicalBalanceSchema,
  historicalRatioSchema,
} from "../src/trading/historical-evaluation-contracts.js";
import { researchRatioSchema } from "../src/trading/trusted-research-contracts.js";

describe("signed zero canonical amounts", () => {
  it("rejects -0 in research and historical ratio numerators", () => {
    expect(researchRatioSchema.safeParse({ numerator: "-0", denominator: "1" }).success).toBe(false);
    expect(historicalRatioSchema.safeParse({ numerator: "-0", denominator: "1" }).success).toBe(false);
  });

  it("rejects -0 in historical balance raw amounts", () => {
    expect(historicalBalanceSchema.safeParse({ asset_id: "asset1", raw: "-0" }).success).toBe(false);
  });

  it("still accepts canonical zero and negative amounts", () => {
    for (const numerator of ["0", "-1", "1"]) {
      expect(researchRatioSchema.safeParse({ numerator, denominator: "1" }).success).toBe(true);
      expect(historicalRatioSchema.safeParse({ numerator, denominator: "1" }).success).toBe(true);
      expect(historicalBalanceSchema.safeParse({ asset_id: "asset1", raw: numerator }).success).toBe(true);
    }
  });
});
