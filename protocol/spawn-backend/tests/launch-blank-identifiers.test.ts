import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085"];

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

describe("blank-rendering launch identifiers", () => {
  it("rejects present identifiers that render as nothing", () => {
    for (const field of [
      "mint_public_key",
      "transaction_signature",
      "verified_mint_address",
    ] as const) {
      for (const value of blanks) {
        const parsed = launch.safeParse(makeLaunch({ [field]: value }));
        expect(parsed.success, `${field}=${JSON.stringify(value)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: `launch.${field} must contain visible text when present`,
              }),
            ]),
          );
        }
      }
    }
  });

  it("rejects a blank parameters.mint_public_key and verified_receipt.mint_address", () => {
    for (const value of blanks) {
      const viaParameters = launch.safeParse(
        makeLaunch({
          parameters: {
            name: "Token",
            symbol: "TKN",
            description: "A token",
            metadata_uri: "https://example.com/token.json",
            mode: "creation_only",
            mint_public_key: value,
          },
        }),
      );
      expect(viaParameters.success).toBe(false);
      if (!viaParameters.success) {
        expect(viaParameters.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["parameters", "mint_public_key"],
              message:
                "launch.parameters.mint_public_key must contain visible text when present",
            }),
          ]),
        );
      }
      const viaReceipt = launch.safeParse(
        makeLaunch({
          state: "finalized",
          transaction_signature: "sig-1",
          verified_receipt: {
            slot: 123,
            network: "mainnet-beta",
            creator_public_key: "wallet-1",
            mint_address: value,
            wallet_public_key: "wallet-1",
            status: "finalized",
          },
        }),
      );
      expect(viaReceipt.success).toBe(false);
      if (!viaReceipt.success) {
        expect(viaReceipt.error.issues).toEqual(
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

  it("accepts real identifiers, null, and omission", () => {
    expect(launch.safeParse(makeLaunch()).success).toBe(true);
    expect(
      launch.safeParse(
        makeLaunch({
          mint_public_key: "mint-1",
          transaction_signature: "sig-1",
          verified_mint_address: "mint-1",
        }),
      ).success,
    ).toBe(true);
  });
});
