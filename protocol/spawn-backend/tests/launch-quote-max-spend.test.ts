import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

function makeLaunch(quote: Record<string, string> | null) {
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
    quote,
  };
}

describe("launch quote max spend", () => {
  it("rejects an estimated total above max_user_spend_lamports", () => {
    const result = launch.safeParse(
      makeLaunch({
        max_user_spend_lamports: "2000000",
        estimated_fees_lamports: "5000",
        account_rent_lamports: "2039280",
        platform_fee_lamports: "0",
        estimated_total_lamports: "4044280",
        wallet_balance_lamports: "10000000",
      }),
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContainEqual([
        "quote",
        "estimated_total_lamports",
      ]);
    }
  });

  it("accepts an estimated total equal to max_user_spend_lamports", () => {
    expect(
      launch.safeParse(
        makeLaunch({
          max_user_spend_lamports: "4044280",
          estimated_fees_lamports: "5000",
          account_rent_lamports: "2039280",
          platform_fee_lamports: "0",
          estimated_total_lamports: "4044280",
          wallet_balance_lamports: "10000000",
        }),
      ).success,
    ).toBe(true);
  });

  it("accepts a quote without an estimated total", () => {
    expect(
      launch.safeParse(
        makeLaunch({
          max_user_spend_lamports: "2000000",
          estimated_fees_lamports: "5000",
          account_rent_lamports: "2039280",
          platform_fee_lamports: "0",
          wallet_balance_lamports: "10000000",
        }),
      ).success,
    ).toBe(true);
  });

  it("accepts a null quote", () => {
    expect(launch.safeParse(makeLaunch(null)).success).toBe(true);
  });
});
