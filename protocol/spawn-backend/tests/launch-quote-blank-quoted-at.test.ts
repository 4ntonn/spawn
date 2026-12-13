import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

const baseLaunch = {
  intent_id: "intent-1",
  agent_id: "agent-1",
  agent_version: 1,
  state: "prepared" as const,
  expected_wallet_public_key: "wallet-1",
  network: "solana",
  parameters_hash: "hash-1",
  transaction_signature: null,
  verified_mint_address: null,
  quote: { max_user_spend_lamports: "1000", estimated_fees_lamports: "10" },
};
const blank = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

describe("launch quote quoted_at visible-text guard", () => {
  it("accepts a visible quoted_at and an omitted one", () => {
    expect(launch.safeParse(baseLaunch).success).toBe(true);
    expect(
      launch.safeParse({
        ...baseLaunch,
        quote: { ...baseLaunch.quote, quoted_at: "2026-12-13T07:00:00Z" },
      }).success,
    ).toBe(true);
  });

  it("rejects a blank-rendering quoted_at at its own path", () => {
    for (const bad of blank) {
      const parsed = launch.safeParse({
        ...baseLaunch,
        quote: { ...baseLaunch.quote, quoted_at: bad },
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["quote", "quoted_at"]);
        expect(parsed.error.issues[0]?.message).toBe(
          "launch.quote.quoted_at must contain visible text when present",
        );
      }
    }
  });
});
