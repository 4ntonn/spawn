import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

const receipt = {
  slot: 123,
  network: "mainnet-beta",
  creator_public_key: "wallet-1",
  mint_address: "mint-1",
  wallet_public_key: "wallet-1",
  status: "finalized" as const,
};
const makeLaunch = (patch: Record<string, unknown>) => ({
  intent_id: "intent-1",
  agent_id: "agent-1",
  agent_version: 1,
  state: "prepared" as const,
  expected_wallet_public_key: "wallet-1",
  network: "mainnet-beta",
  parameters_hash: "sha256:abc",
  transaction_signature: null,
  verified_mint_address: null,
  ...patch,
});

describe("launch state evidence", () => {
  it("accepts prepared, submitted and finalized shapes with their evidence", () => {
    expect(launch.safeParse(makeLaunch({})).success).toBe(true);
    expect(
      launch.safeParse(
        makeLaunch({ state: "submitted", transaction_signature: "sig-1" }),
      ).success,
    ).toBe(true);
    expect(
      launch.safeParse(
        makeLaunch({
          state: "finalized",
          transaction_signature: "sig-1",
          verified_mint_address: "mint-1",
        }),
      ).success,
    ).toBe(true);
    expect(
      launch.safeParse(
        makeLaunch({
          state: "linked",
          transaction_signature: "sig-1",
          verified_mint_address: "mint-1",
          verified_receipt: receipt,
        }),
      ).success,
    ).toBe(true);
    // A finalized launch whose mint is not yet known stays accepted:
    // the receipt/signing carries the mint identity.
    expect(
      launch.safeParse(
        makeLaunch({ state: "finalized", transaction_signature: "sig-1" }),
      ).success,
    ).toBe(true);
  });

  it("refuses a receipt before finality and a sent state without its signature", () => {
    expect(
      launch.safeParse(makeLaunch({ verified_receipt: receipt })).success,
    ).toBe(false);
    expect(
      launch.safeParse(makeLaunch({ state: "submitted" })).success,
    ).toBe(false);
    expect(
      launch.safeParse(
        makeLaunch({ state: "confirming", transaction_signature: null }),
      ).success,
    ).toBe(false);
    expect(
      launch.safeParse(
        makeLaunch({ state: "linked", verified_mint_address: "mint-1" }),
      ).success,
    ).toBe(false);
    // An empty or whitespace-only signature names no transaction.
    expect(
      launch.safeParse(
        makeLaunch({ state: "submitted", transaction_signature: "" }),
      ).success,
    ).toBe(false);
    expect(
      launch.safeParse(
        makeLaunch({ state: "finalized", transaction_signature: "   " }),
      ).success,
    ).toBe(false);
    // Blank-rendering-only signatures name no transaction either.
    for (const blank of ["\u200b", "\u2800", " \u200b "]) {
      expect(
        launch.safeParse(
          makeLaunch({ state: "submitted", transaction_signature: blank }),
        ).success,
      ).toBe(false);
      expect(
        launch.safeParse(
          makeLaunch({ state: "finalized", transaction_signature: blank }),
        ).success,
      ).toBe(false);
    }
  });
});
