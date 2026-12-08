import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { acceptBaseBullOrderQuote } from "../src/external-work/bull-base-order-quote";
import { quoted } from "./bull-base-signed-fixtures";

function expectDomainError(fn: () => unknown, code: string, status: number) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect((caught as DomainError).code).toBe(code);
  expect((caught as DomainError).status).toBe(status);
}

describe("acceptBaseBullOrderQuote nowSeconds validation", () => {
  const conversation: Parameters<typeof acceptBaseBullOrderQuote>[0] =
    JSON.parse(JSON.stringify(quoted.conv));
  const validNow = quoted.response.expiresAt - 3600;

  it("accepts a positive safe integer nowSeconds", () => {
    const result = acceptBaseBullOrderQuote(
      conversation,
      quoted.input,
      quoted.response,
      validNow,
    );
    expect(result.expires_at_seconds).toBe(quoted.response.expiresAt);
  });

  it("rejects non-finite, non-positive, or fractional nowSeconds with 422 INVALID_EXTERNAL_REQUEST", () => {
    for (const invalidNow of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expectDomainError(
        () =>
          acceptBaseBullOrderQuote(
            conversation,
            quoted.input,
            quoted.response,
            invalidNow,
          ),
        "INVALID_EXTERNAL_REQUEST",
        422,
      );
    }
  });
});
