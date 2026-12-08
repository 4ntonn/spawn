import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

function makeLaunch(
  verifiedMintAddress: string | null,
  receiptWalletPublicKey?: string,
) {
  return {
    intent_id: "intent-1",
    agent_id: "agent-1",
    agent_version: 1,
    state: "finalized" as const,
    expected_wallet_public_key: "wallet-1",
    network: "mainnet-beta",
    parameters_hash: "sha256:abc",
    transaction_signature: "sig-1",
    verified_mint_address: verifiedMintAddress,
    ...(receiptWalletPublicKey !== undefined
      ? {
          verified_receipt: {
            slot: 123,
            network: "mainnet-beta",
            creator_public_key: "creator-1",
            mint_address: "mint-1",
            wallet_public_key: receiptWalletPublicKey,
            status: "finalized" as const,
          },
        }
      : {}),
  };
}

describe("launch verified_receipt.wallet_public_key consistency", () => {
  it("accepts matching wallet_public_key or omitted receipt", () => {
    expect(launch.safeParse(makeLaunch("mint-1", "wallet-1")).success).toBe(true);
    expect(launch.safeParse(makeLaunch("mint-1")).success).toBe(true);
  });

  it("rejects mismatched verified_receipt.wallet_public_key and expected_wallet_public_key", () => {
    const parsed = launch.safeParse(makeLaunch("mint-1", "wallet-2"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["verified_receipt", "wallet_public_key"],
            message:
              "launch.verified_receipt.wallet_public_key must match launch.expected_wallet_public_key",
          }),
        ]),
      );
    }
  });
});
