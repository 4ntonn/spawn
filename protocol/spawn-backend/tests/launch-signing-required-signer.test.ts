import { describe, expect, it } from "vitest";
import { launch } from "../../src/api/schemas";

function makeLaunch(overrides: {
  signers?: string[] | null;
  includeSigning?: boolean;
  verifiedMint?: string | null;
} = {}) {
  const {
    signers = ["wallet-1", "mint-1"],
    includeSigning = true,
    verifiedMint = "mint-1",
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
    verified_mint_address: verifiedMint,
    ...(includeSigning
      ? {
          signing:
            signers === null
              ? null
              : {
                  unsigned_message_base64: "msg-1",
                  required_signer_public_keys: signers,
                  expires_at: "2026-12-08T00:00:00.000Z",
                },
        }
      : {}),
  };
}

describe("launch signing required_signer_public_keys consistency", () => {
  it("accepts signing whose required signers include the expected wallet", () => {
    expect(launch.safeParse(makeLaunch()).success).toBe(true);
    expect(
      launch.safeParse(makeLaunch({ signers: ["mint-1", "wallet-1"] })).success,
    ).toBe(true);
    expect(launch.safeParse(makeLaunch({ includeSigning: false })).success).toBe(
      true,
    );
    expect(launch.safeParse(makeLaunch({ signers: null })).success).toBe(true);
  });

  it("rejects signing whose required signers omit the expected wallet", () => {
    const parsed = launch.safeParse(makeLaunch({ signers: ["mint-1"] }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["signing", "required_signer_public_keys"],
            message:
              "launch.signing.required_signer_public_keys must include launch.expected_wallet_public_key",
          }),
        ]),
      );
    }
  });

  it("rejects signing whose required signers name a different wallet", () => {
    const parsed = launch.safeParse(
      makeLaunch({ signers: ["wallet-2", "mint-1"] }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["signing", "required_signer_public_keys"],
            message:
              "launch.signing.required_signer_public_keys must include launch.expected_wallet_public_key",
          }),
        ]),
      );
    }
  });

  it("rejects signing whose required signers omit the known mint", () => {
    const parsed = launch.safeParse(makeLaunch({ signers: ["wallet-1"] }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["signing", "required_signer_public_keys"],
            message:
              "launch.signing.required_signer_public_keys must include launch.verified_mint_address",
          }),
        ]),
      );
    }
  });

  it("rejects signing whose required signers name a stranger instead of the known mint", () => {
    const parsed = launch.safeParse(
      makeLaunch({ signers: ["wallet-1", "someone-else"] }),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["signing", "required_signer_public_keys"],
            message:
              "launch.signing.required_signer_public_keys must include launch.verified_mint_address",
          }),
        ]),
      );
    }
  });

  it("accepts wallet-only signing when the mint is not yet known", () => {
    expect(
      launch.safeParse(
        makeLaunch({ signers: ["wallet-1"], verifiedMint: null }),
      ).success,
    ).toBe(true);
  });
});
