import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore, type BullOrder } from "../src/external-work/bull-funded-order";
import { bullTermsHash } from "../src/external-work/bull-hire";
import { BullX402NonceJournal, type BullX402Offer } from "../src/external-work/bull-x402-nonce";
import { requireBaseBullCrossRailMount } from "../src/external-work/bull-cross-rail-lock";
import { BullObservationQueue } from "../src/external-work/bull-observation-queue";
import { BullOriginalRecoverySource, runBullOriginalObservation } from "../src/external-work/bull-original-recovery";
import { BullRecoveryRuntime } from "../src/external-work/bull-recovery-runtime";
import { terms } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const initial = (terms.expires_at_seconds - 300) * 1000;
const funding = (letter: string) => "0x" + letter.repeat(64);
const holds = [
  { kind: "collision", code: "BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT" },
  { kind: "index mismatch", code: "BULL_CROSS_RAIL_LOCK_INDEX_INVALID" },
] as const;

describe("cross-rail holds in original-order recovery", () => {
  let directory: string, sql: TestSql, orders: BullFundedOrderStore, now: number;
  function open() {
    sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(join(directory, "recovery.sqlite"));
    orders = new BullFundedOrderStore(sql, fn => sql.transaction(fn), () => now);
    new BullX402NonceJournal(sql, fn => sql.transaction(fn), () => now);
  }
  function restart() { sql.db.close(); open(); }
  function recovery() {
    const queue = new BullObservationQueue(sql, fn => sql.transaction(fn), {
      spacingMs: 10, leaseMs: 50, retryMs: 20, maxPending: 1, maxPendingPerRoom: 1,
    });
    const source = new BullOriginalRecoverySource(sql, orders, order => `${order.terms.order_id}-room`);
    const runtime = new BullRecoveryRuntime(sql, queue, source, {
      sweepIntervalMs: 100, pageIntervalMs: 5, errorRetryMs: 20, maxPage: 1,
    });
    return { queue, source, runtime };
  }
  async function fund(orderId: string, letter: string, agreementId: string) {
    const { commitment: _commitment, terms_hash: _termsHash, ...original } = terms;
    const selected = { ...original, order_id: orderId };
    const commitment = hash(selected);
    const selectedTerms = { ...selected, commitment, terms_hash: bullTermsHash("base", commitment) };
    const approvals: BullOrder["approvals"] = {
      buyer: { role: "buyer", owner_id: "buyer-owner", installation_id: terms.buyer_installation,
        wallet: terms.payer, order_digest: hash(selectedTerms), receipt_id: "buyer-approval" },
      seller: { role: "seller", owner_id: "seller-owner", installation_id: terms.seller_installation,
        wallet: terms.payee, order_digest: hash(selectedTerms), receipt_id: "seller-approval" },
    };
    orders.reserve(selectedTerms, approvals);
    orders.bindFundingTransaction(orderId, funding(letter));
    await orders.confirmFunding(orderId, async () => ({
      transaction_hash: funding(letter), agreement_id: agreementId, block_number: 21, block_hash: funding("c"),
    }));
  }
  function hold(kind: typeof holds[number]["kind"]) {
    if (kind === "index mismatch") {
      sql.exec("UPDATE bull_funded_orders SET funding_tx=NULL WHERE order_id='a-held'");
      return;
    }
    const legacy = new TestSql();
    try {
      const journal = new BullX402NonceJournal(legacy, fn => legacy.transaction(fn), () => now);
      const offer: BullX402Offer = {
        request_id: "retained-x402-request", buyer_installation: terms.buyer_installation,
        seller_installation: terms.seller_installation, payer: terms.payer,
        service_revision: terms.service_revision, request_digest: hash("retained request"),
        issued_at_seconds: now / 1000, expires_at_seconds: now / 1000 + 60,
        requirements: { scheme: "bull-agreement", network: "eip155:8453", asset: terms.token,
          amount: terms.amount_micro, payTo: terms.payee, maxTimeoutSeconds: 60,
          extra: { nonce: "nonce_recovery_held_01", arbiter: terms.arbiter,
            windowSeconds: 60, maxWindowSeconds: 3600, resource: hash("resource") } },
      };
      const authority = { allows: () => true };
      const issued = journal.issue(offer, authority);
      journal.reserve({ nonce: offer.requirements.extra.nonce, offer_digest: issued.offer_digest,
        candidate: { funding_transaction_hash: funding("a"), agreement_id: "7" } }, authority);
      const row = legacy.db.prepare("SELECT * FROM bull_x402_nonce_journal").get()!;
      sql.exec("INSERT INTO bull_x402_nonce_journal(nonce,request_id,offer_digest,offer,agreement_id,funding_tx,reservation_id,reserved_at_seconds) VALUES(?,?,?,?,?,?,?,?)",
        row.nonce, row.request_id, row.offer_digest, row.offer, row.agreement_id, row.funding_tx, row.reservation_id, row.reserved_at_seconds);
    } finally { legacy.db.close(); }
  }
  function financialRows() {
    return {
      orders: sql.db.prepare("SELECT * FROM bull_funded_orders ORDER BY order_id").all(),
      candidates: sql.db.prepare("SELECT * FROM bull_x402_nonce_journal ORDER BY nonce").all(),
    };
  }
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "bull-held-recovery-")); now = initial; open(); });
  afterEach(() => { sql.db.close(); rmSync(directory, { recursive: true, force: true }); });

  it.each(holds)("continues a bounded recovery scan past a retained $kind after restart", async ({ kind, code }) => {
    await fund("a-held", "a", "7");
    await fund("z-healthy", "b", "8");
    hold(kind);
    const retained = financialRows();
    restart();
    const { runtime } = recovery(), observed: string[] = [];
    const observe = async (id: string) => { observed.push(id); return "checked" as const; };
    expect(await runtime.tick(() => now, async () => {}, observe)).toMatchObject({
      sweep: { examined: 1, corrupt: 1, queued: 0, wrapped: false }, result: "idle",
    });
    now += 5;
    restart();
    expect(await recovery().runtime.tick(() => now, async () => {}, observe)).toMatchObject({
      sweep: { examined: 1, corrupt: 0, queued: 1 }, result: "checked",
    });
    expect(observed).toEqual(["z-healthy"]);
    expect(() => orders.read("a-held")).toThrow(code);
    expect(() => requireBaseBullCrossRailMount(sql)).toThrow(code);
    expect(financialRows()).toEqual(retained);
  });

  it.each(holds)("ignores an indexed hint for a retained $kind without admitting a wake", async ({ kind }) => {
    await fund("a-held", "a", "7");
    hold(kind);
    const retained = financialRows(), { source, queue, runtime } = recovery();
    expect(source.lookupAgreement("base", "7")).toEqual({ orderId: "a-held", disposition: "corrupt" });
    expect(await runtime.hint({ event: "agreement.ready", chain: "base", agreementId: "7" }, now,
      async () => { throw new Error("held hint must not arm an alarm"); })).toBe("ignored");
    expect(queue.stats(now).pending).toBe(0);
    expect(financialRows()).toEqual(retained);
  });

  it.each(holds)("retains a wake that becomes a $kind while yielding recovery to another original", async ({ kind }) => {
    await fund("a-held", "a", "7");
    await fund("z-healthy", "b", "8");
    const { queue, source } = recovery();
    expect(queue.wake("a-held", "a-held-room", now)).toBe("queued");
    expect(queue.sweep(source.page.bind(source), now, 10).globalFull).toBe(true);
    hold(kind);
    const retained = financialRows(), observed: string[] = [];
    const observe = async (id: string) => { observed.push(id); return "checked" as const; };
    expect(await runBullOriginalObservation(queue, source, observe, () => now)).toBe("binding_blocked");
    expect(queue.parkedStats(now).pending).toBe(1);
    now += 10;
    restart();
    const reopened = recovery();
    expect(reopened.queue.sweep(reopened.source.page.bind(reopened.source), now, 10).queued).toBe(1);
    expect(await runBullOriginalObservation(reopened.queue, reopened.source, observe, () => now)).toBe("checked");
    expect(observed).toEqual(["z-healthy"]);
    expect(reopened.queue.parkedStats(now).pending).toBe(1);
    expect(financialRows()).toEqual(retained);
  });

  it("propagates a real shared-schema failure without advancing the scan or admitting orders", async () => {
    await fund("a-held", "a", "7");
    await fund("z-healthy", "b", "8");
    const { source, queue } = recovery();
    sql.exec("ALTER TABLE bull_x402_nonce_journal RENAME COLUMN funding_tx TO unavailable_funding_tx");
    expect(() => queue.sweep(source.page.bind(source), now, 10)).toThrow(/no such column/);
    expect(() => source.lookupAgreement("base", "7")).toThrow(/no such column/);
    expect(queue.stats(now).pending).toBe(0);
    expect(sql.db.prepare("SELECT after_id FROM bull_obs_scan WHERE id=1").get()).toEqual({ after_id: null });
  });
});
