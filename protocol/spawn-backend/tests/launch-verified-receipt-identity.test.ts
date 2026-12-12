import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

function makeLaunch(overrides: {
  receiptWallet?: string;
  receiptNetwork?: string;
  receiptCreator?: string;
  receiptMint?: string;
  includeReceipt?: boolean;
} = {}) {
  const {
    receiptWallet = "wallet-1",
    receiptNetwork = "mainnet-beta",
    receiptCreator = "wallet-1",
    receiptMint = "mint-1",
    includeReceipt = true,
  } = overrides;
  return {
    intent_id: "intent-1",
    agent_id: "agent-1",
    agent_version: 1,
    state: "finalized" as const,
    expected_wallet_public_key: "wallet-1",
    network: "mainnet-beta",
    parameters_hash: "sha256:abc",
    transaction_signature: "sig-1",
    verified_mint_address: "mint-1",
    ...(includeReceipt
      ? {
          verified_receipt: {
            slot: 123,
            network: receiptNetwork,
            creator_public_key: receiptCreator,
            mint_address: receiptMint,
            wallet_public_key: receiptWallet,
            status: "finalized" as const,
          },
        }
      : {}),
  };
}

describe("launch verified_receipt identity consistency", () => {
  it("accepts a receipt whose wallet, network, and creator match the launch", () => {
    expect(launch.safeParse(makeLaunch()).success).toBe(true);
    expect(launch.safeParse(makeLaunch({ includeReceipt: false })).success).toBe(
      true,
    );
  });

  it("rejects a receipt wallet_public_key that differs from expected_wallet_public_key", () => {
    const parsed = launch.safeParse(makeLaunch({ receiptWallet: "wallet-2" }));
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

  it("rejects a receipt network that differs from the launch network", () => {
    const parsed = launch.safeParse(makeLaunch({ receiptNetwork: "devnet" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["verified_receipt", "network"],
            message:
              "launch.verified_receipt.network must match launch.network",
          }),
        ]),
      );
    }
  });

  it("rejects a receipt creator_public_key that differs from expected_wallet_public_key", () => {
    const parsed = launch.safeParse(makeLaunch({ receiptCreator: "creator-2" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["verified_receipt", "creator_public_key"],
            message:
              "launch.verified_receipt.creator_public_key must match launch.expected_wallet_public_key",
          }),
        ]),
      );
    }
  });
});
