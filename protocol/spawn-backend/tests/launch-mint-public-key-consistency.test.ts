import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

function makeLaunch(overrides: {
  mint_public_key?: string;
  parameters_mint_public_key?: string;
  verified_mint_address?: string | null;
} = {}) {
  const {
    mint_public_key,
    parameters_mint_public_key,
    verified_mint_address = null,
  } = overrides;
  return {
    intent_id: "intent-1",
    agent_id: "agent-1",
    agent_version: 1,
    state: "prepared" as const,
    expected_wallet_public_key: "wallet-1",
    network: "mainnet-beta",
    parameters_hash: "sha256:abc",
    transaction_signature: null,
    verified_mint_address,
    ...(mint_public_key !== undefined ? { mint_public_key } : {}),
    ...(parameters_mint_public_key !== undefined
      ? {
          parameters: {
            name: "Token",
            symbol: "TKN",
            description: "Desc",
            metadata_uri: "https://example.com/meta.json",
            mode: "creation_only" as const,
            mint_public_key: parameters_mint_public_key,
          },
        }
      : {}),
  };
}

describe("launch mint_public_key consistency", () => {
  it("accepts matching mint keys or omitted optional mint fields", () => {
    expect(
      launch.safeParse(
        makeLaunch({
          mint_public_key: "mint-1",
          parameters_mint_public_key: "mint-1",
          verified_mint_address: "mint-1",
        }),
      ).success,
    ).toBe(true);
    expect(
      launch.safeParse(
        makeLaunch({
          mint_public_key: "mint-1",
          verified_mint_address: null,
        }),
      ).success,
    ).toBe(true);
    expect(
      launch.safeParse(
        makeLaunch({
          parameters_mint_public_key: "mint-1",
          verified_mint_address: null,
        }),
      ).success,
    ).toBe(true);
  });

  it("rejects mismatched launch.mint_public_key and launch.parameters.mint_public_key", () => {
    const parsed = launch.safeParse(
      makeLaunch({
        mint_public_key: "mint-1",
        parameters_mint_public_key: "mint-2",
      }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["parameters", "mint_public_key"],
            message:
              "launch.parameters.mint_public_key must match launch.mint_public_key",
          }),
        ]),
      );
    }
  });

  it("rejects mint_public_key or parameters.mint_public_key disagreeing with verified_mint_address", () => {
    const parsedTop = launch.safeParse(
      makeLaunch({
        mint_public_key: "mint-2",
        verified_mint_address: "mint-1",
      }),
    );
    expect(parsedTop.success).toBe(false);
    if (!parsedTop.success) {
      expect(parsedTop.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["mint_public_key"],
            message:
              "launch.mint_public_key must match launch.verified_mint_address",
          }),
        ]),
      );
    }

    const parsedParam = launch.safeParse(
      makeLaunch({
        parameters_mint_public_key: "mint-2",
        verified_mint_address: "mint-1",
      }),
    );
    expect(parsedParam.success).toBe(false);
    if (!parsedParam.success) {
      expect(parsedParam.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["parameters", "mint_public_key"],
            message:
              "launch.parameters.mint_public_key must match launch.verified_mint_address",
          }),
        ]),
      );
    }
  });
});
