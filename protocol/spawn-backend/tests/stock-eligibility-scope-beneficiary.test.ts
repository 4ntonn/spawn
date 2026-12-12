import { describe, expect, it } from "vitest";
import { instrumentEligibilityScopeSchema } from "../src/stock-assets/contracts";

const MINT = "So11111111111111111111111111111111111111112";
const BENEFICIARY = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

function makeScope(
  action: "issuance" | "secondary_trading" | "launch_pair" | "fee_recipient",
  beneficiary: string | null,
) {
  return {
    identity: {
      chain: "solana:mainnet-beta" as const,
      mint: MINT,
      issuer_id: "issuer-1",
      instrument_id: "spyx",
    },
    principal_id: "principal-1",
    beneficiary,
    action,
    provider_id: "provider-1",
    policy_version: "v1",
    terms_version: "v1",
    evidence_kind: "provider_verified" as const,
  };
}

describe("instrumentEligibilityScopeSchema fee_recipient beneficiary requirement", () => {
  it("accepts non-fee-recipient scopes with null beneficiary and fee_recipient scopes with a beneficiary", () => {
    expect(
      instrumentEligibilityScopeSchema.safeParse(
        makeScope("secondary_trading", null),
      ).success,
    ).toBe(true);
    expect(
      instrumentEligibilityScopeSchema.safeParse(
        makeScope("fee_recipient", BENEFICIARY),
      ).success,
    ).toBe(true);
  });

  it("rejects fee_recipient scopes when beneficiary is null", () => {
    const parsed = instrumentEligibilityScopeSchema.safeParse(
      makeScope("fee_recipient", null),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["beneficiary"],
            message:
              "Fee-recipient eligibility requires the exact beneficiary",
          }),
        ]),
      );
    }
  });
});
