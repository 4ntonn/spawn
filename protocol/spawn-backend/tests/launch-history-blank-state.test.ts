import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];

function makeLaunch(history: unknown) {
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
    history,
  };
}

describe("blank-rendering launch history state", () => {
  it("rejects a history entry whose state renders as nothing", () => {
    for (const value of blanks) {
      const parsed = launch.safeParse(
        makeLaunch([{ state: "prepared" }, { state: value }]),
      );
      expect(parsed.success, `state=${JSON.stringify(value)}`).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["history", 1, "state"],
              message: "launch.history.state must contain visible text",
            }),
          ]),
        );
      }
    }
  });

  it("accepts visible history states and an omitted/empty history", () => {
    expect(launch.safeParse(makeLaunch([{ state: "prepared" }])).success).toBe(true);
    expect(
      launch.safeParse(makeLaunch([{ state: "awaiting wallet!" }])).success,
    ).toBe(true);
    expect(launch.safeParse(makeLaunch([])).success).toBe(true);
    const { history: _history, ...withoutHistory } = makeLaunch(undefined);
    expect(launch.safeParse(withoutHistory).success).toBe(true);
  });
});
