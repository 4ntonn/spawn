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
import { readBullOperationsSnapshot } from "../src/external-work/bull-operations-report";
import { terms } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const initial = (terms.expires_at_seconds - 300) * 1000;
const funding = (letter: string) => "0x" + letter.repeat(64);
const holds = [
  { kind: "collision", code: "BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT" },
  { kind: "index mismatch", code: "BULL_CROSS_RAIL_LOCK_INDEX_INVALID" },
] as const;

describe("cross-rail holds in operations reporting", () => {
  let directory: string, sql: TestSql, orders: BullFundedOrderStore, now: number;
  function open() {
    sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(join(directory, "operations.sqlite"));
    orders = new BullFundedOrderStore(sql, fn => sql.transaction(fn), () => now);
    new BullX402NonceJournal(sql, fn => sql.transaction(fn), () => now);
  }
  function restart() { sql.db.close(); open(); }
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
  function hold(kind: typeof holds[number]["kind"], orderId = "a-held", letter = "a", agreementId = "7") {
    if (kind === "index mismatch") {
      sql.exec("UPDATE bull_funded_orders SET funding_tx=NULL WHERE order_id=?", orderId);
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
          extra: { nonce: "nonce_operations_held_01", arbiter: terms.arbiter,
            windowSeconds: 60, maxWindowSeconds: 3600, resource: hash("resource") } },
      };
      const authority = { allows: () => true };
      const issued = journal.issue(offer, authority);
      journal.reserve({ nonce: offer.requirements.extra.nonce, offer_digest: issued.offer_digest,
        candidate: { funding_transaction_hash: funding(letter), agreement_id: agreementId } }, authority);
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
  function report(maxOriginals = 10) {
    return readBullOperationsSnapshot(sql, fn => sql.transaction(fn), orders, order => ({
      roomKey: `${order.terms.order_id}-room`, reservedAtMs: initial - 1000,
      capacityHeld: true, exposure: "locked",
    }), now, maxOriginals);
  }
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "bull-held-operations-")); now = initial; open(); });
  afterEach(() => { sql.db.close(); rmSync(directory, { recursive: true, force: true }); });

  it.each(holds)("reports an unresolved $kind and unrelated originals after storage restart", async ({ kind, code }) => {
    await fund("a-held", "a", "7");
    await fund("z-healthy", "b", "8");
    hold(kind);
    const retained = financialRows();
    restart();
    const snapshot = report();
    expect(snapshot.coverage).toEqual({ complete: true, examined: 2, omittedAtLeast: 0, corruptOriginals: 0, missingRoom: 0 });
    expect(snapshot.heldOriginals).toEqual({
      count: 1,
      byReason: {
        BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT: kind === "collision" ? 1 : 0,
        BULL_CROSS_RAIL_LOCK_INDEX_INVALID: kind === "index mismatch" ? 1 : 0,
      },
      principalByAsset: null, capacityHeld: null, oldestUnresolvedAgeMs: null,
    });
    expect(snapshot.totals).toMatchObject({ originals: 1, unresolvedOriginals: 1, heldCapacity: 1,
      unknownCapacity: 0, unknownUnresolvedAge: 0, oldestKnownUnresolvedAgeMs: 1000 });
    expect(snapshot.rooms).toHaveLength(1);
    expect(snapshot.rooms[0]).toMatchObject({ roomKey: "z-healthy-room", originals: 1 });
    expect(snapshot.principalByAsset[0].exposureMicro.locked).toBe(terms.amount_micro);
    expect(JSON.stringify(snapshot)).not.toContain("a-held");
    expect(JSON.stringify(snapshot)).not.toContain(funding("a"));
    expect(() => orders.read("a-held")).toThrow(code);
    expect(() => requireBaseBullCrossRailMount(sql)).toThrow(code);
    expect(financialRows()).toEqual(retained);
  });

  it.each(holds)("keeps an all-held bounded prefix explicit for a $kind", async ({ kind }) => {
    await fund("a-held", "a", "7");
    await fund("z-healthy", "b", "8");
    hold(kind);
    const partial = report(1);
    expect(partial.coverage).toEqual({ complete: false, examined: 1, omittedAtLeast: 1, corruptOriginals: 0, missingRoom: 0 });
    expect(partial.heldOriginals).toMatchObject({ count: 1, principalByAsset: null,
      capacityHeld: null, oldestUnresolvedAgeMs: null });
    expect(partial.totals.originals).toBe(0);
    expect(partial.principalByAsset).toEqual([]);
    expect(partial.rooms).toEqual([]);
  });

  it("separates both financial hold reasons from corrupt records and classified totals", async () => {
    await fund("a-held", "a", "7");
    await fund("b-held", "b", "8");
    await fund("z-healthy", "d", "9");
    hold("collision");
    hold("index mismatch", "b-held");
    sql.exec("INSERT INTO bull_funded_orders(order_id,chain,body) VALUES(?,?,?)", "c-corrupt", "base", "{invalid");
    const retained = financialRows();
    const snapshot = report();
    expect(snapshot.coverage).toMatchObject({ complete: true, examined: 4, corruptOriginals: 1 });
    expect(snapshot.heldOriginals).toMatchObject({ count: 2, byReason: {
      BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT: 1, BULL_CROSS_RAIL_LOCK_INDEX_INVALID: 1,
    } });
    expect(snapshot.totals.originals).toBe(1);
    expect(snapshot.coverage.examined).toBe(snapshot.totals.originals + snapshot.coverage.corruptOriginals + snapshot.heldOriginals.count);
    expect(snapshot.principalByAsset[0].exposureMicro.locked).toBe(terms.amount_micro);
    expect(financialRows()).toEqual(retained);
  });

  it("propagates an actual shared-schema failure instead of returning a partial financial view", async () => {
    await fund("a-original", "a", "7");
    await fund("z-healthy", "b", "8");
    sql.exec("ALTER TABLE bull_x402_nonce_journal RENAME COLUMN funding_tx TO unavailable_funding_tx");
    const retained = financialRows();
    expect(() => report()).toThrow(/no such column/);
    expect(financialRows()).toEqual(retained);
  });
});
