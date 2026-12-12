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

describe("launch quote lamport amounts", () => {
  it("accepts canonical integer lamport amounts", () => {
    expect(
      launch.safeParse(
        makeLaunch({
          max_user_spend_lamports: "5000000",
          estimated_fees_lamports: "5000",
          account_rent_lamports: "2039280",
          platform_fee_lamports: "0",
          estimated_total_lamports: "4044280",
          wallet_balance_lamports: "10000000",
        }),
      ).success,
    ).toBe(true);
    expect(launch.safeParse(makeLaunch(null)).success).toBe(true);
  });

  it("rejects fractional or non-canonical lamport amounts", () => {
    // Lamports are indivisible: "1.5" lamports cannot be spent, charged or
    // held, so a quote carrying it is malformed, not a rounding choice.
    const invalidQuotes: Array<Record<string, string>> = [
      { max_user_spend_lamports: "1.5", estimated_fees_lamports: "5000" },
      { max_user_spend_lamports: "2000000", estimated_fees_lamports: "0.1" },
      {
        max_user_spend_lamports: "2000000",
        estimated_fees_lamports: "5000",
        wallet_balance_lamports: "2.5",
      },
      { max_user_spend_lamports: "00100", estimated_fees_lamports: "5000" },
      { max_user_spend_lamports: "-100", estimated_fees_lamports: "5000" },
    ];
    for (const quote of invalidQuotes) {
      expect(launch.safeParse(makeLaunch(quote)).success).toBe(false);
    }
  });
});
