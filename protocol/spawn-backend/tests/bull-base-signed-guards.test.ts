import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  BULL_BASE_FEE_SIGNER,
  prepareBaseBullBuyerTransaction,
  verifyBaseBullQuoteSteps,
  type BullBaseGas,
  type BullFeeQuote,
} from "../src/external-work/bull-base-signed";
import { quote, terms } from "./bull-base-signed-fixtures";

const now = terms.expires_at_seconds - 60;

const gas: BullBaseGas = {
  nonce: 0,
  gas_limit: "100000",
  max_fee_per_gas_wei: "1",
  max_priority_fee_per_gas_wei: "0",
};

function expectSigningMismatch(fn: () => unknown) {
  try {
    fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("BULL_BASE_SIGNING_MISMATCH");
    expect((err as DomainError).status).toBe(409);
  }
}

describe("bull-base-signed descriptor and single-read guards", () => {
  it("rejects mutating and throwing getters on fee quote in prepareBaseBullBuyerTransaction", () => {
    const validQuote = quote;
    let expiryReads = 0;
    const mutatingQuote: BullFeeQuote = {
      fee_wei: validQuote.fee_wei,
      signature: validQuote.signature,
      get expires_at_seconds() {
        expiryReads++;
        // Returns valid expiry for validation & verifyMessage, then mutates for calldata encoding.
        return expiryReads <= 2
          ? validQuote.expires_at_seconds
          : validQuote.expires_at_seconds + 3600;
      },
    };
    expectSigningMismatch(() =>
      prepareBaseBullBuyerTransaction(
        terms,
        "fund",
        gas,
        mutatingQuote,
        BULL_BASE_FEE_SIGNER,
        now,
      ),
    );
    expect(expiryReads).toBe(0);

    const throwingQuote = {
      fee_wei: validQuote.fee_wei,
      expires_at_seconds: validQuote.expires_at_seconds,
      get signature() {
        throw new Error("hostile quote signature getter");
      },
    };
    expectSigningMismatch(() =>
      prepareBaseBullBuyerTransaction(
        terms,
        "fund",
        gas,
        throwingQuote as unknown as BullFeeQuote,
        BULL_BASE_FEE_SIGNER,
        now,
      ),
    );

    const inheritedQuote = Object.create(validQuote);
    expectSigningMismatch(() =>
      prepareBaseBullBuyerTransaction(
        terms,
        "fund",
        gas,
        inheritedQuote,
        BULL_BASE_FEE_SIGNER,
        now,
      ),
    );
  });

  it("rejects hostile iterators, sparse arrays, throwing getters, and mutating transaction getters in verifyBaseBullQuoteSteps", () => {
    const hostileSteps = [
      {
        name: "approve",
        get transaction() {
          throw new Error("hostile approve transaction getter");
        },
      },
      {
        name: "createAgreement",
        transaction: {
          chainId: 8453,
          from: terms.payer,
          to: terms.contract,
          value: "0",
          data: "0x",
        },
      },
    ];
    expectSigningMismatch(() =>
      verifyBaseBullQuoteSteps(
        terms,
        hostileSteps as never,
        BULL_BASE_FEE_SIGNER,
        now,
      ),
    );

    const iterSteps: unknown[] = [null, null];
    Object.defineProperty(iterSteps, Symbol.iterator, {
      value() {
        throw new Error("hostile steps iterator");
      },
    });
    expectSigningMismatch(() =>
      verifyBaseBullQuoteSteps(
        terms,
        iterSteps as never,
        BULL_BASE_FEE_SIGNER,
        now,
      ),
    );

    let txReads = 0;
    const mutatingSteps = [
      {
        name: "approve",
        get transaction() {
          txReads++;
          return txReads === 1
            ? {
                chainId: 8453,
                from: terms.payer,
                to: terms.token,
                value: "0",
                data: "0x",
              }
            : null;
        },
      },
      {
        name: "createAgreement",
        transaction: {
          chainId: 8453,
          from: terms.payer,
          to: terms.contract,
          value: "0",
          data: "0x",
        },
      },
    ];
    expectSigningMismatch(() =>
      verifyBaseBullQuoteSteps(
        terms,
        mutatingSteps as never,
        BULL_BASE_FEE_SIGNER,
        now,
      ),
    );
    expect(txReads).toBe(0);
  });
});
