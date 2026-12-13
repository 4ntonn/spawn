import { describe, expect, it } from "vitest";
import { rawForNotional } from "../src/trading/policy";

describe("rawForNotional", () => {
  it("refuses a negative notional before pricing it", () => {
    expect(() => rawForNotional(-1n, {} as never)).toThrow("TRADING_RAW_NOTIONAL_INVALID");
  });
});
