import { describe, expect, it } from "vitest";
import {
  instrumentEligibilitySchema,
  instrumentEligibilityScopeSchema,
} from "../src/stock-assets/contracts";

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

describe("eligibility beneficiary belongs to fee_recipient only", () => {
  it("accepts a beneficiary only on fee_recipient scopes", () => {
    expect(
      instrumentEligibilityScopeSchema.safeParse(
        makeScope("fee_recipient", BENEFICIARY),
      ).success,
    ).toBe(true);
    expect(
      instrumentEligibilityScopeSchema.safeParse(
        makeScope("secondary_trading", null),
      ).success,
    ).toBe(true);
  });

  it("refuses a beneficiary on other actions and none on fee_recipient", () => {
    for (const action of ["issuance", "secondary_trading", "launch_pair"] as const) {
      expect(
        instrumentEligibilityScopeSchema.safeParse(
          makeScope(action, BENEFICIARY),
        ).success,
      ).toBe(false);
    }
    expect(
      instrumentEligibilityScopeSchema.safeParse(
        makeScope("fee_recipient", null),
      ).success,
    ).toBe(false);
    expect(
      instrumentEligibilitySchema.safeParse({
        ...makeScope("issuance", BENEFICIARY),
        schema_version: 1,
        decision: "allowed",
        reason_code: null,
        observed_at_ms: 1_700_000_000_000,
        expires_at_ms: 1_700_003_600_000,
        evidence_ref: "evidence-1",
      }).success,
    ).toBe(false);
  });
});
