import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];

function makeLaunch(signing: unknown) {
  return {
    intent_id: "intent-1",
    agent_id: "agent-1",
    agent_version: 1,
    state: "awaiting_wallet" as const,
    expected_wallet_public_key: "wallet-1",
    network: "mainnet-beta",
    parameters_hash: "sha256:abc",
    signing,
    transaction_signature: null,
    verified_mint_address: null,
  };
}

describe("blank-rendering launch signing expiry", () => {
  it("rejects a signing.expires_at that renders as nothing", () => {
    for (const value of blanks) {
      const parsed = launch.safeParse(
        makeLaunch({
          unsigned_message_base64: "AQABAg==",
          required_signer_public_keys: ["wallet-1"],
          expires_at: value,
        }),
      );
      expect(parsed.success, `expires_at=${JSON.stringify(value)}`).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["signing", "expires_at"],
              message: "launch.signing.expires_at must contain visible text",
            }),
          ]),
        );
      }
    }
  });

  it("accepts a visible expiry and an omitted/null signing block", () => {
    expect(
      launch.safeParse(
        makeLaunch({
          unsigned_message_base64: "AQABAg==",
          required_signer_public_keys: ["wallet-1"],
          expires_at: "2026-12-13T12:00:00.000Z",
        }),
      ).success,
    ).toBe(true);
    expect(launch.safeParse(makeLaunch(null)).success).toBe(true);
    const { signing: _signing, ...withoutSigning } = makeLaunch(undefined);
    expect(launch.safeParse(withoutSigning).success).toBe(true);
  });
});
