import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  prepareBaseBullSettlementRequest,
  readBaseBullBuyerFeeReservations,
  readBaseBullTerminalFeeReservations,
  verifyBaseBullSettlementSignature,
  type BullBaseSettlementRequest,
} from "../src/external-work/bull-base-settlement-signed";
import type { BullOrder } from "../src/external-work/bull-funded-order";
import type { BullBaseGas } from "../src/external-work/bull-base-signed";
import { terms } from "./bull-base-signed-fixtures";

function expectDomainError(fn: () => unknown, code: string) {
  try {
    fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

describe("bull-base-settlement-signed malformed input guards", () => {
  const emptyJournal = {
    read: () => null,
    readAttestation: () => null,
  };

  it("rejects null or malformed order, journal, and saved.request in readBaseBullBuyerFeeReservations as DomainError", () => {
    for (const badOrder of [null, undefined, {}, { terms: null }, { terms: "bad" }]) {
      expectDomainError(
        () => readBaseBullBuyerFeeReservations(badOrder as unknown as BullOrder, emptyJournal),
        "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
      );
      expectDomainError(
        () => readBaseBullTerminalFeeReservations(badOrder as unknown as BullOrder, emptyJournal),
        "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
      );
    }

    const minimalOrder = { terms } as unknown as BullOrder;
    for (const badJournal of [null, undefined, {}]) {
      expectDomainError(
        () =>
          readBaseBullBuyerFeeReservations(
            minimalOrder,
            badJournal as unknown as typeof emptyJournal,
          ),
        "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
      );
    }

    const corruptSavedJournal = {
      read: () => ({
        transaction_hash: "0x" + "1".repeat(64),
        request: null,
      }),
    };
    expectDomainError(
      () =>
        readBaseBullBuyerFeeReservations(
          minimalOrder,
          corruptSavedJournal as unknown as typeof emptyJournal,
        ),
      "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
    );
  });

  it("rejects null or malformed order and gas in prepareBaseBullSettlementRequest as DomainError", () => {
    const validGas: BullBaseGas = {
      nonce: 10,
      gas_limit: "100000",
      max_fee_per_gas_wei: "1",
      max_priority_fee_per_gas_wei: "0",
    };

    for (const badOrder of [null, undefined, {}, { terms: null }]) {
      expectDomainError(
        () =>
          prepareBaseBullSettlementRequest(
            badOrder as unknown as BullOrder,
            "refund",
            validGas,
            "0",
            emptyJournal,
            terms.expires_at_seconds + 1,
          ),
        "BULL_SETTLEMENT_SIGNING_MISMATCH",
      );
    }

    const minimalOrder = { terms } as unknown as BullOrder;
    for (const badGas of [null, undefined, "bad", []]) {
      expectDomainError(
        () =>
          prepareBaseBullSettlementRequest(
            minimalOrder,
            "refund",
            badGas as unknown as BullBaseGas,
            "0",
            emptyJournal,
            terms.expires_at_seconds + 1,
          ),
        "BULL_SETTLEMENT_SIGNING_MISMATCH",
      );
    }
  });

  it("rejects null or malformed request in verifyBaseBullSettlementSignature as DomainError", () => {
    const minimalOrder = { terms } as unknown as BullOrder;
    for (const badRequest of [null, undefined, "bad", []]) {
      expectDomainError(
        () =>
          verifyBaseBullSettlementSignature(
            minimalOrder,
            badRequest as unknown as BullBaseSettlementRequest,
            "0x02",
            emptyJournal,
            terms.expires_at_seconds + 1,
          ),
        "BULL_SETTLEMENT_SIGNING_MISMATCH",
      );
    }
  });

  it("rejects hostile getters and prototype-inherited request fields in verifyBaseBullSettlementSignature as DomainError", () => {
    const minimalOrder = { terms } as unknown as BullOrder;
    const throwingRequest = {
      get unsigned_transaction() {
        throw new Error("hostile request getter");
      },
    };
    expectDomainError(
      () =>
        verifyBaseBullSettlementSignature(
          minimalOrder,
          throwingRequest as unknown as BullBaseSettlementRequest,
          "0x02",
          emptyJournal,
          terms.expires_at_seconds + 1,
        ),
      "BULL_SETTLEMENT_SIGNING_MISMATCH",
    );

    const inheritedRequest = Object.create({
      unsigned_transaction: "0x02",
      kind: "refund",
      additional_fee_bound_wei: "0",
    });
    expectDomainError(
      () =>
        verifyBaseBullSettlementSignature(
          minimalOrder,
          inheritedRequest as unknown as BullBaseSettlementRequest,
          "0x02",
          emptyJournal,
          terms.expires_at_seconds + 1,
        ),
      "BULL_SETTLEMENT_SIGNING_MISMATCH",
    );
  });

  it("rejects negative, non-bigint, missing, or getter-backed attestation.bound in readBaseBullTerminalFeeReservations", async () => {
    const { Wallet } = await import("ethers/wallet");
    const { Interface } = await import("ethers/abi");
    const { Transaction } = await import("ethers/transaction");
    const { hash } = await import("../src/common");
    const { bullHireChains } = await import("../src/external-work/bull-hire");
    const abi = new Interface(["function approve(address spender,uint256 amount)"]);
    const base = bullHireChains.base;
    const payer = new Wallet("0x" + "1".repeat(64));
    const localTerms = { ...terms, payer: payer.address.toLowerCase() };
    const orderDigest = hash(localTerms);
    const approveUnsigned = Transaction.from({
      type: 2,
      chainId: base.id,
      nonce: 1,
      to: localTerms.token,
      data: abi.encodeFunctionData("approve", [localTerms.contract, localTerms.amount_micro]),
      value: 0n,
      gasLimit: 50000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
      accessList: [],
    }).unsignedSerialized;
    const fundUnsigned = Transaction.from({
      type: 2,
      chainId: base.id,
      nonce: 2,
      to: localTerms.contract,
      data: "0x",
      value: 0n,
      gasLimit: 100000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 0n,
      accessList: [],
    }).unsignedSerialized;
    const approveBody = {
      order_id: localTerms.order_id,
      order_digest: orderDigest,
      step: "approve" as const,
      sender: localTerms.payer,
      max_gas_cost_wei: localTerms.max_gas_cost_wei,
      unsigned_transaction: approveUnsigned,
      additional_fee_bound_wei: "0",
    };
    const fundBody = {
      order_id: localTerms.order_id,
      order_digest: orderDigest,
      step: "fund" as const,
      sender: localTerms.payer,
      max_gas_cost_wei: localTerms.max_gas_cost_wei,
      unsigned_transaction: fundUnsigned,
      additional_fee_bound_wei: "0",
    };
    const approveTx = "0x" + "a".repeat(64);
    const fundTx = "0x" + "b".repeat(64);
    const order = {
      terms: localTerms,
      order_digest: orderDigest,
      funding_tx: fundTx,
      lock: { transaction_hash: fundTx, agreement_id: "7" },
    } as unknown as BullOrder;
    const read = (_orderId: string, step: "approve" | "fund") =>
      step === "approve"
        ? { transaction_hash: approveTx, request: { ...approveBody, request_id: hash(approveBody) } }
        : { transaction_hash: fundTx, request: { ...fundBody, request_id: hash(fundBody) } };
    const buyerHeld = 150000n;

    for (const badAttestation of [
      { buyer_held: buyerHeld, approval_transaction_hash: approveTx, bound: -1000n },
      { buyer_held: buyerHeld, approval_transaction_hash: approveTx, bound: "500" },
      { buyer_held: buyerHeld, approval_transaction_hash: approveTx, bound: undefined },
      {
        buyer_held: buyerHeld,
        approval_transaction_hash: approveTx,
        get bound() {
          throw new Error("hostile bound getter");
        },
      },
    ]) {
      expectDomainError(
        () =>
          readBaseBullTerminalFeeReservations(order, {
            read,
            readAttestation: () => badAttestation as never,
          } as never),
        "BULL_ATTESTATION_FEE_HISTORY_REQUIRED",
      );
    }
  });
});
