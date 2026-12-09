import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import {
  BullFundedOrderStore,
  prepareBullFundedOrder,
  type BullFundedTerms,
  type BullOrder,
} from "../src/external-work/bull-funded-order";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";
import { deferredPayment } from "./bull-credit-rpc";
import { TestSql } from "./sql";

// confirmBaseCreditClaim is the documented read-only recovery for a later
// withdrawal: the host passes the claim transaction hash and the destination.
// The claim verifier it wraps accepts either hex case for both, and the
// destination was already accepted in either case. Only the claim hash was
// refused in upper case, and any malformed value escaped as a raw ZodError.

const wallet = (n: string) => "0x" + n.repeat(40);
const evmHash = (n: string) => "0x" + n.repeat(64);
const actor = (id: string) => ({ installation_id: id, bot_name: id, room_ids: [] });
const participant = (id: string) => ({ ...actor(id), active: true, can_read: true, can_write: true });
const fundingTx = evmHash("a"),
  releaseTx = evmHash("e");
const lock = {
  transaction_hash: fundingTx,
  block_hash: evmHash("b"),
  block_number: 20,
  agreement_id: "21",
};

function approvals(terms: BullFundedTerms): BullOrder["approvals"] {
  const signed = (role: "buyer" | "seller") => {
    const installation = role === "buyer" ? terms.buyer_installation : terms.seller_installation;
    return {
      role,
      owner_id: installation + "-owner",
      installation_id: installation,
      wallet: role === "buyer" ? terms.payer : terms.payee,
      receipt_id: "approval-" + installation,
      order_digest: hash(terms),
    };
  };
  return { buyer: signed("buyer"), seller: signed("seller") };
}

type Payment = ReturnType<typeof deferredPayment>;
async function deferredRelease(
  beforeConfirm?: (journal: BullFundedOrderStore, id: string, payment: Payment) => Promise<void>,
) {
  const sql = new TestSql();
  const now = 1_800_000_000_000;
  const tx = <T>(fn: () => T) => sql.transaction(fn);
  const conversations = new AgentConversationStore(sql, tx, () => now);
  const journal = new BullFundedOrderStore(sql, tx, () => now);
  const opened = conversations.open(
    actor("buyer"),
    {
      target: { kind: "installation", installation_id: "seller" },
      idempotency_key: "open",
      message: "Check this source revision",
    },
    { participant: participant("seller") },
  );
  const ids = { conversation_id: opened.conversation_id, transcript_hash: opened.transcript_hash };
  conversations.agree(actor("buyer"), ids);
  conversations.agree(actor("seller"), ids);
  const drafted = conversations.draft(actor("buyer"), {
    ...ids,
    idempotency_key: "draft",
    proposal: {
      title: "Compatibility review",
      summary: "Review pinned source",
      deliverable: "One report",
      acceptance_criteria: ["Reproduce output"],
      proposed_micro_usdc: "25000000",
    },
  });
  const terms = prepareBullFundedOrder(drafted, {
    ...ids,
    draft_id: drafted.draft!.draft_id,
    chain: "base",
    payer: wallet("1"),
    payee: wallet("2"),
    arbiter: wallet("3"),
    expiry_hours: 1,
    allow_bull_quote: true,
    service_revision: hash("v1"),
    expires_at_seconds: now / 1000 + 3600,
    max_protocol_fee_wei: "10000",
    max_gas_cost_wei: "20000",
  });
  const id = journal.reserve(terms, approvals(terms)).terms.order_id;
  journal.bindFundingTransaction(id, fundingTx);
  await journal.confirmFunding(id, async () => lock);
  const order = await journal.admitWork(id, async () => lock, () => id);
  const delivery = { revision: 1, artifact_hash: hash("checked artifact"), receipt_id: "file-v1" };
  journal.recordDelivery(id, delivery);
  journal.recordReview(id, {
    delivery,
    order_digest: order.order_digest,
    arbiter: wallet("3"),
    owner_id: "independent",
    decision: "accept",
    receipt_id: "verdict-1",
  });
  const planned = journal.planSettlement(id, "release", releaseTx);
  const payment = deferredPayment(planned, "release", order.terms.payee);
  await beforeConfirm?.(journal, id, payment);
  await journal.confirmBaseSettlement(id, payment.rpc);
  expect(journal.read(id)?.settlement_check).toBe("credit_unclaimed");
  return { journal, id, payee: order.terms.payee, ...payment };
}

function domainCode(error: unknown) {
  return error instanceof DomainError ? `${error.code} ${error.status}` : String(error);
}

describe("confirmBaseCreditClaim caller input", () => {
  it("pays a claim named by its upper-case transaction hash, as the verifier and destination already allow", async () => {
    const { journal, id, payee, rpc, claim } = await deferredRelease();
    const upper = "0x" + claim.slice(2).toUpperCase();
    const paid = await journal.confirmBaseCreditClaim(id, upper, payee.toUpperCase().replace("0X", "0x"), rpc);
    expect(paid).toMatchObject({
      status: "released",
      settlement_check: "confirmed",
      terminal: { transaction_hash: claim, recipient: payee },
    });
    // The paid recovery path answers the same hash in either case without a read.
    const offline = async () => {
      throw new Error("unexpected network read");
    };
    await expect(journal.confirmBaseCreditClaim(id, upper, payee, offline)).resolves.toEqual(paid);
    await expect(journal.confirmBaseCreditClaim(id, claim, payee, offline)).resolves.toEqual(paid);
  });

  it.each([
    ["a short claim hash", "0x1234", "dest"],
    ["a claim hash without 0x", "f".repeat(64), "dest"],
    ["a non-string claim hash", 7, "dest"],
    ["a short destination", "claim", "0x1234"],
    ["a non-string destination", "claim", null],
  ])("refuses %s with a typed error and no network read", async (_, tx, to) => {
    const { journal, id, payee, claim } = await deferredRelease();
    const before = journal.read(id);
    let reads = 0;
    const counting = async () => {
      reads++;
      return null;
    };
    const error = await journal
      .confirmBaseCreditClaim(
        id,
        (tx === "claim" ? claim : tx) as string,
        (to === "dest" ? payee : to) as string,
        counting,
      )
      .catch((caught: unknown) => caught);
    expect(domainCode(error)).toBe("INVALID_EXTERNAL_REQUEST 422");
    expect(reads).toBe(0);
    expect(journal.read(id)).toEqual(before);
  });
});

describe("Base evidence a node has not served yet", () => {
  // An indexing or staggered node can return null for a transaction, a header
  // or a log page while the receipt is already there. That is the same not-yet
  // result as a missing receipt: no 409, and the recorded original stays.
  const unserved = (rpc: BullBaseRpc, method: string, param?: unknown): BullBaseRpc =>
    async (name, args) =>
      name === method && (param === undefined || args[0] === param) ? null : rpc(name, args);

  it("keeps the settlement intent when the finalized header is not served, then records the credit", async () => {
    await deferredRelease(async (journal, id, { rpc }) => {
      const before = journal.read(id);
      await expect(
        journal.confirmBaseSettlement(id, unserved(rpc, "eth_getBlockByNumber", "finalized")),
      ).resolves.toEqual(before);
      expect(journal.read(id)).toEqual(before);
    });
  });

  it.each([
    ["the claim transaction", "eth_getTransactionByHash"],
    ["the claim history page", "eth_getLogs"],
    ["the finalized header", "eth_getBlockByNumber"],
  ])("keeps the deferred credit when %s is not served, then pays the claim", async (_name, method) => {
    const { journal, id, payee, rpc, claim } = await deferredRelease();
    const before = journal.read(id);
    await expect(
      journal.confirmBaseCreditClaim(id, claim, payee, unserved(rpc, method)),
    ).resolves.toEqual(before);
    expect(journal.read(id)).toEqual(before);
    await expect(journal.confirmBaseCreditClaim(id, claim, payee, rpc)).resolves.toMatchObject({
      settlement_check: "confirmed",
      terminal: { transaction_hash: claim, recipient: payee },
    });
  });
});
