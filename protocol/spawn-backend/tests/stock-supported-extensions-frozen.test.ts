import { describe, expect, it } from "vitest";
import { STOCK_SUPPORTED_EXTENSIONS } from "../src/stock-assets/contracts";

describe("stock supported extension list", () => {
  it("cannot be widened through its export", () => {
    expect(Object.isFrozen(STOCK_SUPPORTED_EXTENSIONS)).toBe(true);
    expect(() =>
      (STOCK_SUPPORTED_EXTENSIONS as unknown as string[]).push("InjectedExtension"),
    ).toThrow();
    expect(STOCK_SUPPORTED_EXTENSIONS).toContain("TransferHook");
    expect(STOCK_SUPPORTED_EXTENSIONS).not.toContain("InjectedExtension");
  });
});
