import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  BULL_BASE_FEE_SIGNER,
  prepareBaseBullBuyerTransaction,
  verifyBaseBullQuoteSteps,
  type BullBaseGas,
  type BullFeeQuote,
  type BullSigningTerms,
} from "../src/external-work/bull-base-signed";
import { quote, quoted, terms } from "./bull-base-signed-fixtures";

const validGas: BullBaseGas = {
  nonce: 1,
  gas_limit: "250000",
  max_fee_per_gas_wei: "1000000000",
  max_priority_fee_per_gas_wei: "100000000",
};

const now = terms.expires_at_seconds - 600;

function expectSigningMismatch(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe("BULL_BASE_SIGNING_MISMATCH");
    expect((error as DomainError).status).toBe(409);
    return;
  }
  throw new Error("expected BULL_BASE_SIGNING_MISMATCH");
}

describe("bull-base-signed input boundary guards", () => {
  it("maps malformed quote/signature objects when terms.fee_quote is pinned to BULL_BASE_SIGNING_MISMATCH instead of TypeError", () => {
    const pinnedTerms: BullSigningTerms = { ...terms, fee_quote: quote };
    for (const badQuote of [
      null,
      undefined,
      { ...quote, signature: null },
      { ...quote, signature: 12345 },
    ]) {
      expectSigningMismatch(() =>
        prepareBaseBullBuyerTransaction(
          pinnedTerms,
          "fund",
          validGas,
          badQuote as unknown as BullFeeQuote,
          BULL_BASE_FEE_SIGNER,
          now,
        ),
      );
    }

    expectSigningMismatch(() =>
      prepareBaseBullBuyerTransaction(
        pinnedTerms,
        "fund",
        null as unknown as BullBaseGas,
        quote,
        BULL_BASE_FEE_SIGNER,
        now,
      ),
    );
  });

  it("maps malformed planner steps in verifyBaseBullQuoteSteps to BULL_BASE_SIGNING_MISMATCH instead of TypeError", () => {
    const validTerms: BullSigningTerms = {
      ...terms,
      expires_at_seconds: quoted.response.expiresAt,
      terms_hash: quoted.response.termsHash,
    };
    const [approveStep, createStep] = quoted.response.steps;
    const validNow = quoted.response.expiresAt - 600;

    for (const badSteps of [
      null,
      undefined,
      "not-an-array",
      [null, createStep],
      [{ name: "approve", transaction: null }, createStep],
      [
        { ...approveStep, transaction: { ...approveStep.transaction, from: null } },
        createStep,
      ],
      [
        approveStep,
        { ...createStep, transaction: { ...createStep.transaction, data: null } },
      ],
      [
        approveStep,
        { ...createStep, transaction: { ...createStep.transaction, to: 42 } },
      ],
    ]) {
      expectSigningMismatch(() =>
        verifyBaseBullQuoteSteps(
          validTerms,
          badSteps as unknown as Parameters<typeof verifyBaseBullQuoteSteps>[1],
          BULL_BASE_FEE_SIGNER,
          validNow,
        ),
      );
    }
  });

  it("still accepts valid pinned quotes and valid planner steps", () => {
    const pinnedTerms: BullSigningTerms = { ...terms, fee_quote: quote };
    const unsigned = prepareBaseBullBuyerTransaction(
      pinnedTerms,
      "fund",
      validGas,
      quote,
      BULL_BASE_FEE_SIGNER,
      now,
    );
    expect(unsigned.startsWith("0x02")).toBe(true);

    const validTerms: BullSigningTerms = {
      ...terms,
      expires_at_seconds: quoted.response.expiresAt,
      terms_hash: quoted.response.termsHash,
    };
    const parsedQuote = verifyBaseBullQuoteSteps(
      validTerms,
      quoted.response.steps,
      BULL_BASE_FEE_SIGNER,
      quoted.response.expiresAt - 600,
    );
    expect(parsedQuote.fee_wei).toBe(quoted.response.steps[1].transaction.value);
    expect(parsedQuote.expires_at_seconds).toBe(quoted.response.quoteExpiresAt);
  });
});
