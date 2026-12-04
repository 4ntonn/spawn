import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  acceptBaseBullOrderQuote,
  prepareBaseBullOrderQuote,
} from "../src/external-work/bull-base-order-quote";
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

describe("bull-base-order-quote DomainError normalization", () => {
  const conversation: Parameters<typeof prepareBaseBullOrderQuote>[0] =
    JSON.parse(JSON.stringify(quoted.conv));
  const now = quoted.response.expiresAt - 3600;

  it("raises 422 INVALID_EXTERNAL_REQUEST instead of ZodError on invalid quote input", () => {
    const badInput = { ...quoted.input, expiry_hours: -1 } as unknown as Parameters<
      typeof prepareBaseBullOrderQuote
    >[1];
    expectDomainError(
      () => prepareBaseBullOrderQuote(conversation, badInput),
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
    expectDomainError(
      () => acceptBaseBullOrderQuote(conversation, badInput, quoted.response, now),
      "INVALID_EXTERNAL_REQUEST",
      422,
    );
  });

  it("raises 409 BULL_BASE_SIGNING_MISMATCH instead of ZodError on malformed planner responses", () => {
    for (const malformed of [
      null,
      { ...quoted.response, chainId: 1 },
      { ...quoted.response, steps: quoted.response.steps.slice(0, 1) },
      { ...quoted.response, expiresAt: 1.5 },
    ]) {
      expectDomainError(
        () => acceptBaseBullOrderQuote(conversation, quoted.input, malformed, now),
        "BULL_BASE_SIGNING_MISMATCH",
        409,
      );
    }
  });
});
