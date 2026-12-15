import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  authorized,
  exactOffer,
  type Authority,
  type BullX402Offer,
} from "../src/external-work/bull-x402-retained";

const validOfferInput: BullX402Offer = {
  request_id: "req-guard-1",
  buyer_installation: "buyer-inst",
  seller_installation: "seller-inst",
  payer: "0x1111111111111111111111111111111111111111",
  service_revision: "sha256:" + "a".repeat(64),
  request_digest: "sha256:" + "b".repeat(64),
  issued_at_seconds: 1700000000,
  expires_at_seconds: 1700003600,
  requirements: {
    scheme: "bull-agreement",
    network: "eip155:8453",
    asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    amount: "1000000",
    payTo: "0x2222222222222222222222222222222222222222",
    maxTimeoutSeconds: 7200,
    extra: {
      nonce: "nonce_guard_001",
      arbiter: "0x3333333333333333333333333333333333333333",
      windowSeconds: 300,
      maxWindowSeconds: 600,
      resource: "sha256:" + "c".repeat(64),
    },
  },
};

function expectDomainError(fn: () => unknown, code: string, status = 409) {
  try {
    fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
    expect((err as DomainError).status).toBe(status);
  }
}

describe("bull-x402-retained authority and parser guards", () => {
  it("fails closed with BULL_X402_HOST_AUTHORITY_REQUIRED on revoked Proxy, mutating/throwing allows getter, and throwing allows()", () => {
    const offer = exactOffer(validOfferInput);

    const revoked = Proxy.revocable<Authority>({ allows: () => true }, {});
    revoked.revoke();
    expectDomainError(
      () => authorized(revoked.proxy, offer, null),
      "BULL_X402_HOST_AUTHORITY_REQUIRED",
    );

    const throwingGetter = {
      get allows() {
        throw new Error("hostile allows getter");
      },
    } as unknown as Authority;
    expectDomainError(
      () => authorized(throwingGetter, offer, null),
      "BULL_X402_HOST_AUTHORITY_REQUIRED",
    );

    let reads = 0;
    const mutatingGetter = {
      get allows() {
        reads++;
        return reads === 1 ? () => true : "not-a-function";
      },
    } as unknown as Authority;
    authorized(mutatingGetter, offer, null);
    expect(reads).toBe(1);

    const throwingCall: Authority = {
      allows() {
        throw new Error("hostile allows call");
      },
    };
    expectDomainError(
      () => authorized(throwingCall, offer, null),
      "BULL_X402_HOST_AUTHORITY_REQUIRED",
    );

    const customDomainErr: Authority = {
      allows() {
        throw new DomainError("BULL_X402_CUSTOM_DENY", 403);
      },
    };
    expectDomainError(
      () => authorized(customDomainErr, offer, null),
      "BULL_X402_CUSTOM_DENY",
      403,
    );
  });

  it("fails closed with BULL_X402_INVALID_INPUT on revoked Proxy or throwing getter inputs in exactOffer", () => {
    const revoked = Proxy.revocable(validOfferInput, {});
    revoked.revoke();
    expectDomainError(
      () => exactOffer(revoked.proxy),
      "BULL_X402_INVALID_INPUT",
    );

    const throwingOffer = {
      ...validOfferInput,
      get request_id() {
        throw new Error("hostile offer getter");
      },
    };
    expectDomainError(
      () => exactOffer(throwingOffer),
      "BULL_X402_INVALID_INPUT",
    );
  });
});
