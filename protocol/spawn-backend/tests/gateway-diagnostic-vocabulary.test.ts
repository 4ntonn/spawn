import { describe, expect, it } from "vitest";
import * as policy from "../src/gateway-diagnostic-policy";

describe("gateway sanitized-message vocabulary", () => {
  it("does not export the mutable vocabulary set", () => {
    expect("gatewayMessageWords" in policy).toBe(false);
  });

  it("still accepts vocabulary messages and rejects words outside the vocabulary", () => {
    expect(policy.isSanitizedGatewayMessage("provider timeout [redacted]")).toBe(true);
    expect(policy.isSanitizedGatewayMessage("unexpected raw secret_value")).toBe(false);
    expect(policy.isSanitizedGatewayMessage("")).toBe(false);
  });
});
