import { Interface } from "ethers/abi";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore, type BullOrder, type BullFundedTerms } from "../src/external-work/bull-funded-order";
import { BullBaseBuyerWalletJournal, type BullBaseBuyerMandate } from "../src/external-work/bull-base-buyer-wallet";
import { prepareBaseBullSettlementRequest, readBaseBullBuyerFeeReservations, verifyBaseBullSettlementSignature } from "../src/external-work/bull-base-settlement-signed";
import { terms, quote } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const payer = new Wallet("0x" + "42".repeat(32));
// Offline fixture only: deliberately unreachable nonces and one-wei gas cap.
const gas = { nonce: 9007199254740000, gas_limit: "400000", max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" };
const terminalGas = { ...gas, nonce: gas.nonce + 2, gas_limit: "100000" };
const now = quote.expires_at_seconds - 300;
const id = terms.order_id;
const abi = new Interface(["function release(uint256)", "function refund(uint256)"]);
const open = new Set<TestSql>();
function approvals(t: BullFundedTerms): BullOrder["approvals"] {
  const item = (role: "buyer" | "seller") => ({
    role, owner_id: role + "-owner", installation_id: role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t), wallet: role === "buyer" ? t.payer : t.payee, receipt_id: role + "-signature",
  });
  return { buyer: item("buyer"), seller: item("seller") };
}
async function fixture() {
  const sql = new TestSql(); open.add(sql);
  const tx = <T>(fn: () => T) => sql.transaction(fn);
  const orders = new BullFundedOrderStore(sql, tx, () => now * 1000);
  const journal = new BullBaseBuyerWalletJournal(sql, tx, orders, () => now * 1000);
  const mandate: BullBaseBuyerMandate = {
    allows: () => true,
    signOnly: async (r) => payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async () => { throw Error("no broadcast in this fixture"); },
  };
  const rpc = async (method: string) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_call") return "0x" + BigInt(terms.amount_micro).toString(16).padStart(64, "0");
    throw Error("unexpected RPC");
  };
  orders.reserve(terms, approvals(terms));
  journal.prepare(id, "approve", gas, quote, "2000", mandate);
  const approval = await journal.sign(id, "approve", mandate, rpc);
  journal.prepare(id, "fund", { ...gas, nonce: gas.nonce + 1 }, quote, "3000", mandate);
  const funding = await journal.sign(id, "fund", mandate, rpc);
  const lock = { transaction_hash: funding, block_hash: "0x" + "b".repeat(64), block_number: 20, agreement_id: "21" };
  await orders.confirmFunding(id, async () => lock);
  const order = orders.read(id)!;
  return { orders, journal, order, approval, funding, lock };
}
afterEach(() => { for (const sql of open) sql.db.close(); open.clear(); });

describe("direct Base settlement sign-only adapter", () => {
  it("rejects malformed bytes in the retained buyer fee evidence", async () => {
    const { order, journal } = await fixture();
    const saved = journal.read(id, "approve")!;
    const { request_id: _, ...body } = saved.request;
    const request = { ...body, unsigned_transaction: "0x02ff" };
    expect(() => readBaseBullBuyerFeeReservations(order, {
      read: () => ({ ...saved, request: { ...request, request_id: hash(request) } }),
    })).toThrow(expect.objectContaining({ code: "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED", status: 409 }));
  });

  it("rejects inconsistent retained buyer fees before canonical serialization", async () => {
    const { order, journal } = await fixture();
    const saved = journal.read(id, "approve")!;
    const decoded = Transaction.from(saved.request.unsigned_transaction);
    decoded.maxPriorityFeePerGas = decoded.maxFeePerGas! + 1n;
    const decode = vi.spyOn(Transaction, "from").mockReturnValueOnce(decoded);
    try {
      expect(() => readBaseBullBuyerFeeReservations(order, { read: () => saved }))
        .toThrow(expect.objectContaining({ code: "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED", status: 409 }));
    } finally {
      decode.mockRestore();
    }
  });

  it("binds refund bytes, original buyer holds and the aggregate fee ceiling", async () => {
    const { order, journal, approval, funding } = await fixture();
    const expiry = terms.expires_at_seconds + 1;
    // @ts-expect-error A pre-upgrade JavaScript adapter cannot prove an absent attestation hold.
    expect(() => prepareBaseBullSettlementRequest(order, "refund", terminalGas, "7000", { read: journal.read.bind(journal) }, expiry))
      .toThrow("BULL_ATTESTATION_FEE_HISTORY_REQUIRED");
    const req = prepareBaseBullSettlementRequest(order, "refund", terminalGas, "7000", journal, expiry);
    expect(req).toMatchObject({
      sender: terms.payer, approval_transaction_hash: approval, funding_transaction_hash: funding,
      prior_gas_bound_wei: "805000", settlement_gas_bound_wei: "107000", aggregate_gas_bound_wei: "912000",
    });
    const tx = Transaction.from(req.unsigned_transaction);
    expect(tx.data).toBe(abi.encodeFunctionData("refund", [21]));
    expect(tx.value).toBe(0n);
    const signed = await payer.signTransaction(tx);
    expect(verifyBaseBullSettlementSignature(order, req, signed, journal, expiry)).toBe(Transaction.from(signed).hash);
    const bad = await payer.signTransaction({ ...tx.toJSON(), data: abi.encodeFunctionData("refund", [22]) });
    expect(() => verifyBaseBullSettlementSignature(order, req, bad, journal, expiry)).toThrow();
    const wrong = new Wallet("0x" + "63".repeat(32));
    expect(() => verifyBaseBullSettlementSignature(order, {...req, aggregate_gas_bound_wei: "1"}, signed, journal, expiry)).toThrow();
    expect(() => prepareBaseBullSettlementRequest(order, "refund", terminalGas, terms.max_gas_cost_wei, journal, expiry)).toThrow("BULL_AGGREGATE_GAS_LIMIT");
    expect(() => prepareBaseBullSettlementRequest(order, "refund", { ...terminalGas, nonce: gas.nonce + 1 }, "0", journal, expiry)).toThrow();
    expect(() => prepareBaseBullSettlementRequest(order, "refund", terminalGas, "0", journal, terms.expires_at_seconds)).toThrow("BULL_REFUND_NOT_AVAILABLE");
    expect(() => prepareBaseBullSettlementRequest(order, "refund", terminalGas, "0", { read: () => null, readAttestation: () => null }, expiry)).toThrow("BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED");
    // Agreement ids start at 1 (attestation refuses zero the same way): a
    // stored lock naming agreement 0 must not mint a refund(0) request.
    const zeroAgreement = { ...order, lock: { ...order.lock!, agreement_id: "0" } };
    expect(() => prepareBaseBullSettlementRequest(zeroAgreement, "refund", terminalGas, "7000", journal, expiry))
      .toThrow("BULL_SETTLEMENT_SIGNING_MISMATCH");
    const otherSigned = await wrong.signTransaction(tx);
    expect(() => verifyBaseBullSettlementSignature(order, req, otherSigned, journal, expiry)).toThrow();
  });
  it("requires the current independently accepted delivery and binds the arbiter, not the buyer", async () => {
    const { orders, order, journal, lock, approval } = await fixture();
    const delivery = { revision: 1, artifact_hash: hash("artifact"), receipt_id: "artifact-1" };
    await orders.admitWork(id, async () => lock, () => id);
    orders.recordDelivery(id, delivery);
    const review = { delivery, order_digest: order.order_digest, arbiter: terms.arbiter, owner_id: "independent-owner", decision: "accept" as const, receipt_id: "review-1" };
    orders.recordReview(id, review);
    const accepted = orders.read(id)!;
    expect(() => prepareBaseBullSettlementRequest(accepted, "release", terminalGas, "7000", journal, now))
      .toThrow("BULL_FINALIZED_ORIGINAL_ATTESTATION_REQUIRED");
    // The wallet-journal suite exercises the concrete reader and its finalized receipt.
    const verified = { read: journal.read.bind(journal), readAttestation: () => ({
      request_id: hash("attestation"), transaction_hash: "0x" + "aa".repeat(32),
      approval_transaction_hash: approval, buyer_held: 805000n, nonce: terminalGas.nonce - 1, bound: 50000n, finalized: true,
    }) };
    const req = prepareBaseBullSettlementRequest(accepted, "release", terminalGas, "7000", verified, now);
    expect(req.sender).toBe(terms.arbiter);
    expect(req.review_digest).toBe(hash(review));
    expect(Transaction.from(req.unsigned_transaction).data).toBe(abi.encodeFunctionData("release", [21]));
    const buyerSigned = await payer.signTransaction(Transaction.from(req.unsigned_transaction));
    expect(() => verifyBaseBullSettlementSignature(accepted, req, buyerSigned, verified, now)).toThrow();
    for (const bad of [
      { ...accepted, review: null },
      { ...accepted, review: {...review, decision: "reject" as const} },
      { ...accepted, delivery: {...delivery, revision: 2} },
      { ...accepted, review: {...review, owner_id: accepted.approvals.buyer.owner_id} },
    ]) expect(() => prepareBaseBullSettlementRequest(bad, "release", terminalGas, "0", verified, now)).toThrow("BULL_ACCEPTED_DELIVERY_REQUIRED");
    expect(() => prepareBaseBullSettlementRequest(accepted, "release", terminalGas, "0", verified, terms.expires_at_seconds)).toThrow();
    expect(() => verifyBaseBullSettlementSignature(accepted, req, "0x02ff", verified, now))
      .toThrow("BULL_SETTLEMENT_SIGNING_MISMATCH");
    expect(() => verifyBaseBullSettlementSignature(accepted, { ...req, unsigned_transaction: "0x02ff" }, buyerSigned, verified, now))
      .toThrow("BULL_SETTLEMENT_SIGNING_MISMATCH");
  });
});
