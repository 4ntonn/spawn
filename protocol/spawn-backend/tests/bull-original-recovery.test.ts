import { expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { BullFundedOrderStore, bullFundingInput, prepareBullFundedOrder, type BullOrder } from "../src/external-work/bull-funded-order";
import { BullObservationQueue } from "../src/external-work/bull-observation-queue";
import { BullOriginalRecoverySource, runBullOriginalObservation } from "../src/external-work/bull-original-recovery";
import { TestSql } from "./sql";

it("recovers one original from the actual Bull order journal through its existing funding verifier", async () => {
  const sql = new TestSql();
  try {
    let now = 1_800_000_000_000;
    const tx = <T>(fn: () => T): T => sql.transaction(fn);
    const conversations = new AgentConversationStore(sql, tx, () => now);
    const journal = new BullFundedOrderStore(sql, tx, () => now);
    const buyer = { installation_id: "buyer", bot_name: "Buyer", room_ids: ["source-room"] };
    const seller = { installation_id: "seller", bot_name: "Seller", room_ids: ["target-room"] };
    const opened = conversations.open(buyer, {
      idempotency_key: "open", target: { kind: "installation", installation_id: seller.installation_id }, message: "Review a synthetic source",
    }, { participant: { ...seller, active: true, can_read: true, can_write: true } });
    const identity = { conversation_id: opened.conversation_id, transcript_hash: opened.transcript_hash };
    conversations.agree(buyer, identity);
    conversations.agree(seller, identity);
    const draft = conversations.draft(buyer, { ...identity, idempotency_key: "draft", proposal: {
      title: "Review", summary: "Review source", deliverable: "Report", acceptance_criteria: ["Reproduce output"], proposed_micro_usdc: "25000000",
    }});
    const terms = prepareBullFundedOrder(draft, bullFundingInput.parse({
      ...identity, draft_id: draft.draft!.draft_id, chain: "base", payer: "0x" + "1".repeat(40), payee: "0x" + "2".repeat(40),
      arbiter: "0x" + "3".repeat(40), expiry_hours: 1, allow_bull_quote: true, service_revision: hash("v1"),
      expires_at_seconds: now / 1000 + 3600, max_protocol_fee_wei: "10000", max_gas_cost_wei: "20000",
    }));
    const approvals: BullOrder["approvals"] = {
      buyer: { role: "buyer", owner_id: "buyer-owner", installation_id: buyer.installation_id, wallet: terms.payer, receipt_id: "buyer-proof", order_digest: hash(terms) },
      seller: { role: "seller", owner_id: "seller-owner", installation_id: seller.installation_id, wallet: terms.payee, receipt_id: "seller-proof", order_digest: hash(terms) },
    };
    const original = journal.reserve(terms, approvals);
    const queue = new BullObservationQueue(sql, tx, { spacingMs: 10, leaseMs: 50, retryMs: 20, maxPending: 2, maxPendingPerRoom: 1 });
    const source = new BullOriginalRecoverySource(sql, journal, order => order.order_digest === original.order_digest ? "source-room" : null);
    const sweep = () => queue.sweep(source.page.bind(source), now, 10);
    expect(sweep()).toMatchObject({ inactive: 1, queued: 0 });
    const fundingHash = "0x" + "a".repeat(64);
    journal.bindFundingTransaction(terms.order_id, fundingHash);
    expect(sweep()).toMatchObject({ queued: 1 });
    const lock = { transaction_hash: fundingHash, agreement_id: "21", block_hash: "0x" + "b".repeat(64), block_number: 20 };
    const verify = vi.fn(async () => lock);
    const observe = async (id: string, stillCurrent: () => boolean) => {
      expect(stillCurrent()).toBe(true);
      await journal.confirmFunding(id, verify);
      return "checked" as const;
    };
    expect(await runBullOriginalObservation(queue, source, observe, () => now)).toBe("checked");
    expect(verify).toHaveBeenCalledWith(terms, fundingHash);
    expect(journal.read(terms.order_id)).toMatchObject({ status: "funded", funding_tx: fundingHash, lock, terminal: null, job_id: null });
    now += 10;
    expect(sweep()).toMatchObject({ queued: 1 });
    expect(await runBullOriginalObservation(queue, source, observe, () => now)).toBe("checked");
    expect(verify).toHaveBeenCalledTimes(1);
    expect(journal.read(terms.order_id)?.terminal).toBeNull();
  } finally { sql.db.close(); }
});

it("keeps a released_unreviewed order eligible when the observed receipt is a refund, not a release", () => {
  const fundingTx = "0x" + "a".repeat(64);
  const base = {
    terms: { order_id: "order-1" },
    status: "released_unreviewed",
    settlement_check: "confirmed",
    funding_tx: fundingTx,
    lock: { transaction_hash: fundingTx, agreement_id: "21" },
    terminal: { kind: "release", transaction_hash: "0x" + "c".repeat(64), agreement_id: "21" },
  };
  const sourceFor = (receiptKind: string) => new BullOriginalRecoverySource(
    {} as never,
    { read: () => ({ ...base, observed_settlement: {
      receipt: { kind: receiptKind, transaction_hash: "0x" + "d".repeat(64), agreement_id: "21" },
      review_chronology: "unproven",
    } }) as never },
    () => "source-room",
  );
  // Provider capacity treats this row as held (receipt.kind must be
  // "release"); recovery must not retire it from reconciliation polling.
  expect(sourceFor("refund").lookup("order-1")).toEqual(
    { orderId: "order-1", roomId: "source-room", disposition: "eligible" });
  expect(sourceFor("release").lookup("order-1")).toEqual(
    { orderId: "order-1", disposition: "terminal" });
});
