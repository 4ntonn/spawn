import { describe, expect, it } from "vitest";
import { isSanitizedGatewayMessage } from "../src/gateway-diagnostic-policy";

describe("isSanitizedGatewayMessage runtime input guard", () => {
  it("accepts sanitized vocabulary messages and rejects disallowed words", () => {
    expect(isSanitizedGatewayMessage("provider timeout [redacted]")).toBe(true);
    expect(isSanitizedGatewayMessage("unexpected raw secret_value")).toBe(false);
    expect(isSanitizedGatewayMessage("")).toBe(false);
  });

  it("returns false instead of throwing TypeError for non-string runtime inputs", () => {
    for (const invalid of [null, undefined, 42, {}, []]) {
      expect(isSanitizedGatewayMessage(invalid)).toBe(false);
    }
  });
});
