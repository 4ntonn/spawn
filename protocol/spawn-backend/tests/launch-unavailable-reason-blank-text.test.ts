import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0007", "\u0085"];

function makeLaunch(overrides: Record<string, unknown> = {}) {
  return {
    intent_id: "intent-1",
    agent_id: "agent-1",
    agent_version: 1,
    state: "prepared" as const,
    expected_wallet_public_key: "wallet-1",
    network: "mainnet-beta",
    parameters_hash: "sha256:abc",
    transaction_signature: null,
    verified_mint_address: null,
    ...overrides,
  };
}

describe("retained launch diagnostics", () => {
  it("preserves optional reason text without inventing a native writer invariant", () => {
    for (const unavailable_reason of [...blanks, "wallet not connected"]) {
      expect(launch.parse(makeLaunch({ unavailable_reason })).unavailable_reason).toBe(unavailable_reason);
    }
    expect(launch.parse(makeLaunch({ unavailable_reason: null })).unavailable_reason).toBeNull();
    expect(launch.parse(makeLaunch()).unavailable_reason).toBeUndefined();
  });
});
