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
});
