import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  acceptBaseBullOrderQuote,
  prepareBaseBullOrderQuote,
} from "../src/external-work/bull-base-order-quote";
import { quoted } from "./bull-base-signed-fixtures";

const conv = structuredClone(quoted.conv) as unknown as Parameters<
  typeof prepareBaseBullOrderQuote
>[0];

function expectDomainError(fn: () => unknown, code: string, status: number) {
  try {
    fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
    expect((err as DomainError).status).toBe(status);
  }
}

describe("bull-base-order-quote hostile input and planner response guards", () => {
  it("fails closed with 422 INVALID_EXTERNAL_REQUEST on revoked Proxy or throwing getter inputs", () => {
    const revoked = Proxy.revocable(quoted.input, {});
    revoked.revoke();

    expectDomainError(
      () => prepareBaseBullOrderQuote(conv, revoked.proxy as never),
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
    expectDomainError(
      () =>
        acceptBaseBullOrderQuote(
          conv,
          revoked.proxy as never,
          {},
          1796243700,
        ),
      "INVALID_EXTERNAL_REQUEST",
      422,
    );

    const throwingInput = {
      ...quoted.input,
      get chain() {
        throw new Error("hostile input getter");
      },
    };
    expectDomainError(
      () => prepareBaseBullOrderQuote(conv, throwingInput as never),
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
    expectDomainError(
      () =>
        acceptBaseBullOrderQuote(
          conv,
          throwingInput as never,
          {},
          1796243700,
        ),
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
  });

  it("fails closed with 409 BULL_BASE_SIGNING_MISMATCH on revoked Proxy or throwing getter planner responses", () => {
    const revokedRaw = Proxy.revocable({ chainId: 8453 }, {});
    revokedRaw.revoke();
    expectDomainError(
      () =>
        acceptBaseBullOrderQuote(
          conv,
          quoted.input,
          revokedRaw.proxy,
          1796243700,
        ),
      "BULL_BASE_SIGNING_MISMATCH",
      409,
    );

    const throwingRaw = {
      get chainId() {
        throw new Error("hostile planner response getter");
      },
    };
    expectDomainError(
      () =>
        acceptBaseBullOrderQuote(
          conv,
          quoted.input,
          throwingRaw,
          1796243700,
        ),
      "BULL_BASE_SIGNING_MISMATCH",
      409,
    );
  });
});
