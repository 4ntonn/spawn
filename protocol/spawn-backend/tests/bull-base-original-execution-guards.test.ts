import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import type { BullBuyerWalletRequest } from "../src/external-work/bull-base-buyer-wallet";
import {
  observeBaseBullOriginalExecution,
  observeBaseBullOriginalRevert,
  type BaseBullOriginalWalletEntry,
  type BaseBullReceiptSource,
} from "../src/external-work/bull-base-original-execution";

const payer = new Wallet("0x" + "42".repeat(32));
const token = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

async function validOriginal(): Promise<BaseBullOriginalWalletEntry> {
  const tx = Transaction.from({
    type: 2,
    chainId: 8453,
    nonce: 9007199254740000,
    to: token,
    value: 0,
    data: "0x095ea7b3" + "00".repeat(64),
    gasLimit: 50000,
    maxFeePerGas: 5,
    maxPriorityFeePerGas: 1,
    accessList: [],
  });
  const signed = Transaction.from(await payer.signTransaction(tx));
  const body = {
    order_id: "original-order",
    order_digest: hash("terms"),
    step: "approve" as const,
    sender: payer.address.toLowerCase(),
    unsigned_transaction: tx.unsignedSerialized,
    quote_expiry_seconds: 2000000000,
    additional_fee_bound_wei: "2000",
    max_gas_cost_wei: "300000",
  };
  const request: BullBuyerWalletRequest = { ...body, request_id: hash(body) };
  return { request, transaction_hash: signed.hash! };
}

describe("observeBaseBullOriginalExecution / Revert hostile sources guards", () => {
  it("maps revoked Proxy and throwing length Proxy sources to typed DomainError", async () => {
    const original = await validOriginal();
    const revoked = Proxy.revocable<BaseBullReceiptSource[]>([], {});
    revoked.revoke();

    const throwingLength = new Proxy<BaseBullReceiptSource[]>([], {
      get(target, prop, receiver) {
        if (prop === "length") throw new Error("boom-length");
        return Reflect.get(target, prop, receiver);
      },
    });

    for (const [fn, expectedCode] of [
      [observeBaseBullOriginalExecution, "BULL_INDEPENDENT_RECEIPT_SOURCES_REQUIRED"],
      [observeBaseBullOriginalRevert, "BULL_INDEPENDENT_REVERT_SOURCES_REQUIRED"],
    ] as const) {
      for (const badSources of [revoked.proxy, throwingLength]) {
        let caught: unknown;
        try {
          await fn(original, badSources as unknown as readonly [BaseBullReceiptSource, BaseBullReceiptSource]);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect((caught as DomainError).code).toBe(expectedCode);
        expect((caught as DomainError).status).toBe(409);
      }
    }
  });
});
