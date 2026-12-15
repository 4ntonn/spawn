import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { bullX402ObservedCommitment } from "../src/external-work/bull-x402-commitment";

function expectDomainError(fn: () => unknown, code: string, status: number) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect((caught as DomainError).code).toBe(code);
  expect((caught as DomainError).status).toBe(status);
}

describe("bullX402ObservedCommitment fail-closed guards", () => {
  const valid = {
    payTo: "0x1111111111111111111111111111111111111111",
    nonce: "nonce_12345678",
    resource: "sha256:" + "a".repeat(64),
  };

  it("computes deterministic commitment for valid input", () => {
    expect(bullX402ObservedCommitment(valid)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("fails closed with 422 BULL_X402_COMMITMENT_INPUT_INVALID on revoked Proxy or throwing getter inputs", () => {
    const revoked = Proxy.revocable(valid, {});
    revoked.revoke();
    expectDomainError(
      () => bullX402ObservedCommitment(revoked.proxy),
      "BULL_X402_COMMITMENT_INPUT_INVALID",
      422,
    );

    const throwingInput = {
      ...valid,
      get payTo() {
        throw new Error("hostile payTo getter");
      },
    };
    expectDomainError(
      () => bullX402ObservedCommitment(throwingInput),
      "BULL_X402_COMMITMENT_INPUT_INVALID",
      422,
    );
  });
});
