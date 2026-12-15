import { describe, expect, it } from "vitest";
import { gatewayMessageWords, isSanitizedGatewayMessage } from "../src/gateway-diagnostic-policy";

describe("gateway message vocabulary is not widenable through its export", () => {
  it("exports a frozen word list", () => {
    expect(Object.isFrozen(gatewayMessageWords)).toBe(true);
    expect(gatewayMessageWords).toContain("provider");
    expect(() => (gatewayMessageWords as string[]).push("secret_value")).toThrow();
  });

  it("a word added through the export is still not sanitized", () => {
    expect(isSanitizedGatewayMessage("provider secret_value")).toBe(false);
    expect(isSanitizedGatewayMessage("provider timeout [redacted]")).toBe(true);
  });
});
