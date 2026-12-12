import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM module
import { researchFundingEvidence } from "../src/core/research-participation-authority.mjs";

const validGrant = {
  payer_ref: "prin_sender",
  sender: { actor: { principal_ref: "prin_sender" } },
  recipient: { actor: { principal_ref: "prin_recipient" } },
};

const validBudget = {
  mode: "external_self",
  cap_micro_usd: null,
  authorization_ref: null,
  payer_ref: "prin_sender",
};

describe("researchFundingEvidence fail-closed and single-read guards", () => {
  it("returns null instead of throwing on throwing getters, revoked proxies, and non-object inputs", () => {
    const throwingBudget = Object.defineProperty({}, "mode", {
      enumerable: true,
      get() {
        throw new TypeError("getter failed");
      },
    });
    const throwingGrant = Object.defineProperty({}, "sender", {
      enumerable: true,
      get() {
        throw new TypeError("getter failed");
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    expect(researchFundingEvidence(throwingBudget, validGrant)).toBeNull();
    expect(researchFundingEvidence(validBudget, throwingGrant)).toBeNull();
    expect(researchFundingEvidence(revocable.proxy, validGrant)).toBeNull();
    expect(researchFundingEvidence(validBudget, revocable.proxy)).toBeNull();
    expect(researchFundingEvidence([], validGrant)).toBeNull();
    expect(researchFundingEvidence(validBudget, [])).toBeNull();
    expect(researchFundingEvidence(null, validGrant)).toBeNull();
    expect(researchFundingEvidence(validBudget, null)).toBeNull();
  });

  it("reads budget.payer_ref once so a changing getter cannot spoof the returned payer_ref", () => {
    let reads = 0;
    const budget = {
      mode: "external_self",
      cap_micro_usd: null,
      authorization_ref: null,
      get payer_ref() {
        reads++;
        return reads === 1 ? "prin_sender" : "prin_spoofed";
      },
    };
    const evidence = researchFundingEvidence(budget, validGrant);
    expect(reads).toBe(1);
    expect(evidence).toEqual({
      mode: "external_self",
      payer_ref: "prin_sender",
      platform_charge_micro_usd: "0",
      buyer_charge_micro_usd: "0",
      external_cost: "unknown",
    });
  });
});
