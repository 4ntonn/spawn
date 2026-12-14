import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function makeLaunch(receipt: Record<string, unknown>) {
  return {
    intent_id: "intent-1",
    agent_id: "agent-1",
    agent_version: 1,
    state: "finalized" as const,
    expected_wallet_public_key: "wallet-1",
    network: "mainnet-beta",
    parameters_hash: "sha256:abc",
    transaction_signature: "sig-1",
    verified_mint_address: null,
    verified_receipt: {
      slot: 42,
      network: "mainnet-beta",
      creator_public_key: "wallet-1",
      mint_address: "mint-1",
      wallet_public_key: "wallet-1",
      status: "finalized" as const,
      ...receipt,
    },
  };
}

describe("blank-rendering launch verified_receipt fields", () => {
  it("rejects a finalized receipt whose mint_address renders as nothing", () => {
    for (const mint_address of blanks) {
      const parsed = launch.safeParse(makeLaunch({ mint_address }));
      expect(parsed.success, JSON.stringify(mint_address)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["verified_receipt", "mint_address"],
              message:
                "launch.verified_receipt.mint_address must contain visible text",
            }),
          ]),
        );
      }
    }
  });

  it("rejects blank-rendering network, creator and wallet on the receipt", () => {
    for (const field of ["network", "creator_public_key", "wallet_public_key"] as const) {
      const parsed = launch.safeParse(makeLaunch({ [field]: "\u2800" }));
      expect(parsed.success, field).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["verified_receipt", field],
              message: `launch.verified_receipt.${field} must contain visible text`,
            }),
          ]),
        );
      }
    }
  });

  it("still accepts a visible receipt and an omitted receipt", () => {
    expect(launch.safeParse(makeLaunch({})).success).toBe(true);
    const { verified_receipt: _omitted, ...withoutReceipt } = makeLaunch({});
    expect(launch.safeParse(withoutReceipt).success).toBe(true);
    expect(
      launch.safeParse({ ...makeLaunch({}), verified_receipt: null }).success,
    ).toBe(true);
  });
});
