import { describe, expect, it } from "vitest";
import { historicalRatioSchema } from "../src/trading/historical-evaluation-contracts";

describe("historical ratio canonical form", () => {
  it("keeps reduced ratios the kernel emits", () => {
    for (const value of [
      { numerator: "0", denominator: "1" },
      { numerator: "1", denominator: "10000" },
      { numerator: "-3", denominator: "2" },
      { numerator: "1100", denominator: "1" },
    ]) expect(historicalRatioSchema.safeParse(value).success).toBe(true);
  });

  it("refuses non-reduced spellings of the same value", () => {
    for (const value of [
      { numerator: "2", denominator: "4" },
      { numerator: "0", denominator: "5" },
      { numerator: "-6", denominator: "4" },
      { numerator: "1000", denominator: "1000" },
    ]) expect(historicalRatioSchema.safeParse(value).success).toBe(false);
  });
});
