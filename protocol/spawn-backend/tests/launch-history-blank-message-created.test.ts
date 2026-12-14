import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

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

describe("blank-rendering launch history message and created_at", () => {
  it("preserves legacy optional message text", () => {
    for (const message of blanks) {
      const parsed = launch.parse(makeLaunch([{ state: "prepared", message }]));
      expect(parsed.history![0]!.message).toBe(message);
    }
  });

  it("rejects a present history created_at that renders as nothing", () => {
    for (const created_at of blanks) {
      const parsed = launch.safeParse(
        makeLaunch([{ state: "prepared", created_at }]),
      );
      expect(parsed.success, JSON.stringify(created_at)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["history", 0, "created_at"],
              message:
                "launch.history.created_at must contain visible text when present",
            }),
          ]),
        );
      }
    }
  });

  it("still accepts visible values and omitted fields", () => {
    expect(
      launch.safeParse(
        makeLaunch([
          {
            state: "prepared",
            message: "Launch prepared",
            created_at: "2026-12-13T00:00:00.000Z",
          },
        ]),
      ).success,
    ).toBe(true);
    expect(launch.safeParse(makeLaunch([{ state: "prepared" }])).success).toBe(
      true,
    );
    expect(launch.safeParse(makeLaunch([])).success).toBe(true);
  });
});
