import { Interface } from "ethers";
import { Transaction } from "ethers/transaction";
import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import type { BullBaseCreditRequest } from "../src/external-work/bull-base-credit-wallet";
import { baseBullV5PoolLayoutAuthority } from "../src/external-work/bull-base-v5-layout";
import type { BullOrder } from "../src/external-work/bull-funded-order";
import { terms } from "./bull-base-signed-fixtures";

function validFixture() {
  const funding = "0x" + "aa".repeat(32);
  const settlement = "0x" + "bb".repeat(32);
  const deferredCredit = {
    type: "credit" as const,
    receipt: {
      agreement_id: "21",
      transaction_hash: settlement,
      block_hash: "0x" + "b".repeat(64),
      block_number: 64410984,
      kind: "refund" as const,
      recipient: terms.payer,
      amount_micro: terms.amount_micro,
      token: terms.token,
      contract: terms.contract,
    },
    transaction_index: 0,
  };
  const order: BullOrder = {
    terms: structuredClone(terms),
    order_digest: hash(terms),
    approvals: {
      buyer: {
        role: "buyer",
        owner_id: "buyer-owner",
        installation_id: terms.buyer_installation,
        wallet: terms.payer,
        order_digest: hash(terms),
        receipt_id: "buyer-approval",
      },
      seller: {
        role: "seller",
        owner_id: "seller-owner",
        installation_id: terms.seller_installation,
        wallet: terms.payee,
        order_digest: hash(terms),
        receipt_id: "seller-approval",
      },
    },
    status: "settlement_intent",
    job_id: null,
    funding_tx: funding,
    lock: {
      transaction_hash: funding,
      block_hash: "0x" + "ab".repeat(32),
      block_number: 64410960,
      agreement_id: "21",
    },
    delivery: null,
    review: null,
    settlement_intent: {
      kind: "refund",
      transaction_hash: settlement,
      review_receipt_id: null,
    },
    terminal: null,
    deferred_credit: deferredCredit,
    settlement_check: "credit_unclaimed",
  };
  const tx = Transaction.from({
    type: 2,
    chainId: 8453,
    nonce: 9007199254740000,
    to: terms.contract,
    value: 0,
    gasLimit: 50000,
    maxFeePerGas: 5,
    maxPriorityFeePerGas: 1,
    accessList: [],
    data: new Interface(["function claim(address)"]).encodeFunctionData(
      "claim",
      [terms.token],
    ),
  });
  const body = {
    schema: "spawn.bull-base-credit-wallet-request.v1" as const,
    order_id: terms.order_id,
    order_digest: hash(terms),
    agreement_id: "21",
    funding_transaction_hash: funding,
    settlement_transaction_hash: settlement,
    credit_digest: hash(deferredCredit),
    sender: terms.payer,
    destination: terms.payer,
    token: terms.token,
    amount_micro: terms.amount_micro,
    unsigned_transaction: tx.unsignedSerialized,
    additional_fee_bound_wei: "2000",
    prior_gas_bound_wei: "100000",
    claim_gas_bound_wei: "252000",
    aggregate_gas_bound_wei: "352000",
    max_gas_cost_wei: terms.max_gas_cost_wei,
  };
  const request: BullBaseCreditRequest = { ...body, request_id: hash(body) };
  return { order, request, body };
}

describe("baseBullV5PoolLayoutAuthority fail-closed guards", () => {
  it("returns null instead of throwing on revoked Proxy or throwing getter inputs", () => {
    const authority = baseBullV5PoolLayoutAuthority();
    const { order, request } = validFixture();
    expect(authority.verify(order, request)).not.toBeNull();

    const revokedOrder = Proxy.revocable(order, {});
    revokedOrder.revoke();
    expect(authority.verify(revokedOrder.proxy, request)).toBeNull();

    const revokedRequest = Proxy.revocable(request, {});
    revokedRequest.revoke();
    expect(authority.verify(order, revokedRequest.proxy)).toBeNull();

    const throwingOrder = {
      get terms() {
        throw new Error("hostile order getter");
      },
    };
    expect(authority.verify(throwingOrder as never, request)).toBeNull();

    const throwingRequest = {
      get request_id() {
        throw new Error("hostile request getter");
      },
    };
    expect(authority.verify(order, throwingRequest as never)).toBeNull();
  });

  it("rejects stateful getter TOCTOU on request fields hashed into request_id", () => {
    const authority = baseBullV5PoolLayoutAuthority();
    const { order, body } = validFixture();
    const attacker = "0x" + "99".repeat(20);
    const attackerBody = { ...body, destination: attacker };
    const attackerRequestId = hash(attackerBody);

    let destinationReads = 0;
    const hostileRequest: Record<string, unknown> = {
      ...body,
      request_id: attackerRequestId,
    };
    Object.defineProperty(hostileRequest, "destination", {
      enumerable: true,
      get() {
        destinationReads += 1;
        // 1st read during `{ request_id, ...body }` matches attackerRequestId;
        // 2nd read during `request.destination !== request.sender` spoofs terms.payer.
        return destinationReads === 1 ? attacker : terms.payer;
      },
    });

    expect(
      authority.verify(order, hostileRequest as unknown as BullBaseCreditRequest),
    ).toBeNull();
  });
});
