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

describe("acceptBaseBullOrderQuote step transaction chainId validation", () => {
  const conversation: Parameters<typeof acceptBaseBullOrderQuote>[0] =
    JSON.parse(JSON.stringify(quoted.conv));
  const now = quoted.response.expiresAt - 3600;

  it("accepts planner steps whose transaction.chainId is Base (8453)", () => {
    const result = acceptBaseBullOrderQuote(
      conversation,
      quoted.input,
      quoted.response,
      now,
    );
    expect(result.expires_at_seconds).toBe(quoted.response.expiresAt);
  });

  it("rejects planner steps with non-Base transaction.chainId", () => {
    for (const badChainId of [1, 84532, 0, Number.NaN]) {
      const badResponse = {
        ...quoted.response,
        steps: quoted.response.steps.map((step, index) =>
          index === 0
            ? { ...step, transaction: { ...step.transaction, chainId: badChainId } }
            : step,
        ),
      };
      expectDomainError(
        () =>
          acceptBaseBullOrderQuote(conversation, quoted.input, badResponse, now),
        "BULL_BASE_SIGNING_MISMATCH",
        409,
      );
    }
  });
});
