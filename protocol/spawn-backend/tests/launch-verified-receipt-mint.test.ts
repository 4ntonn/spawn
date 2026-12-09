import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

function makeLaunch(
  verifiedMintAddress: string | null,
  receiptMintAddress?: string,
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
    ...(receiptMintAddress !== undefined
      ? {
          verified_receipt: {
            slot: 123,
            network: "mainnet-beta",
            // A genuine verified receipt always has creator == wallet
            // (spawn-token/src/receipt.ts requires creator_public_key to
            // equal wallet_public_key when the receipt is verified).
            creator_public_key: "wallet-1",
            mint_address: receiptMintAddress,
            wallet_public_key: "wallet-1",
            status: "finalized" as const,
          },
        }
      : {}),
  };
}

describe("launch verified_receipt.mint_address consistency", () => {
  it("accepts matching mint_address, null verified_mint_address, or omitted receipt", () => {
    expect(launch.safeParse(makeLaunch("mint-1", "mint-1")).success).toBe(true);
    expect(launch.safeParse(makeLaunch(null, "mint-1")).success).toBe(true);
    expect(launch.safeParse(makeLaunch("mint-1")).success).toBe(true);
  });

  it("rejects mismatched verified_receipt.mint_address and verified_mint_address", () => {
    const parsed = launch.safeParse(makeLaunch("mint-1", "mint-2"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["verified_receipt", "mint_address"],
            message:
              "launch.verified_receipt.mint_address must match launch.verified_mint_address",
          }),
        ]),
      );
    }
  });
});
