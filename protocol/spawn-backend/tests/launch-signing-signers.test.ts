import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

function makeLaunch(requiredSignerPublicKeys: string[]) {
  return {
    intent_id: "intent-1",
    agent_id: "agent-1",
    agent_version: 1,
    state: "awaiting_wallet" as const,
    expected_wallet_public_key: "WalletPubKey111111111111111111111111111111111",
    network: "solana:mainnet",
    parameters_hash: "sha256:abc",
    signing: {
      unsigned_message_base64: "AQABAg==",
      required_signer_public_keys: requiredSignerPublicKeys,
      expires_at: "2026-12-07T12:00:00.000Z",
    },
    transaction_signature: null,
    verified_mint_address: null,
  };
}

describe("schemas launch.signing.required_signer_public_keys uniqueness", () => {
  it("accepts distinct required_signer_public_keys", () => {
    const parsed = launch.safeParse(
      makeLaunch([
        "WalletPubKey111111111111111111111111111111111",
        "MintPubKey22222222222222222222222222222222222",
      ]),
    );
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate required_signer_public_keys", () => {
    const parsed = launch.safeParse(
      makeLaunch([
        "WalletPubKey111111111111111111111111111111111",
        "WalletPubKey111111111111111111111111111111111",
      ]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["signing", "required_signer_public_keys"],
            message: "Duplicate required_signer_public_keys in launch signing",
          }),
        ]),
      );
    }
  });
});
