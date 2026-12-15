import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import { BullX402NonceJournal, type BullX402Offer } from "../src/external-work/bull-x402-nonce";
import { requireBaseBullOrderLockIndex } from "../src/external-work/bull-cross-rail-lock";
import { terms } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const tx = (c: string) => "0x" + c.repeat(64);
const initial = terms.expires_at_seconds - 300;
const auth = { allows: () => true };

function setupCoLocatedConflict() {
  const sql = new TestSql();
  const atomic = <T>(fn: () => T) => sql.transaction(fn);
  const now = () => initial * 1000;
  new BullFundedOrderStore(sql, atomic, now);
  const x402 = new BullX402NonceJournal(sql, atomic, now);
  const offer: BullX402Offer = {
    request_id: "x402-req-guard",
    buyer_installation: terms.buyer_installation,
    seller_installation: terms.seller_installation,
    payer: terms.payer,
    service_revision: terms.service_revision,
    request_digest: hash("guard-req"),
    issued_at_seconds: initial,
    expires_at_seconds: initial + 60,
    requirements: {
      scheme: "bull-agreement",
      network: "eip155:8453",
      asset: terms.token,
      amount: terms.amount_micro,
      payTo: terms.payee,
      maxTimeoutSeconds: 60,
      extra: {
        nonce: "nonce_guard_01",
        arbiter: terms.arbiter,
        windowSeconds: 60,
        maxWindowSeconds: 3600,
        resource: hash("guard-resource"),
      },
    },
  };
  const issued = x402.issue(offer, auth);
  x402.reserve(
    {
      nonce: "nonce_guard_01",
      offer_digest: issued.offer_digest,
      candidate: { funding_transaction_hash: tx("a"), agreement_id: "7" },
    },
    auth,
  );
  return sql;
}

function expectLockIndexInvalid(fn: () => unknown) {
  try {
    fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("BULL_CROSS_RAIL_LOCK_INDEX_INVALID");
    expect((err as DomainError).status).toBe(500);
  }
}

describe("requireBaseBullOrderLockIndex descriptor and single-read guards", () => {
  it("rejects a mutating getter on row.chain that would otherwise bypass cross-rail exclusivity", () => {
    const sql = setupCoLocatedConflict();
    try {
      let reads = 0;
      const hostileRow = {
        order_id: terms.order_id,
        funding_tx: tx("a"),
        agreement_id: "7",
        get chain() {
          return reads++ === 0 ? "base" : "solana";
        },
      };
      const order = {
        terms: { order_id: terms.order_id, chain: "base" },
        funding_tx: tx("a"),
        lock: { agreement_id: "7" },
      };
      expectLockIndexInvalid(() => requireBaseBullOrderLockIndex(sql, hostileRow, order));
    } finally {
      sql.db.close();
    }
  });

  it("rejects mutating getters on row.funding_tx and row.agreement_id that would hide an x402 lock conflict", () => {
    const sql = setupCoLocatedConflict();
    try {
      let txReads = 0;
      let idReads = 0;
      const hostileRow = {
        order_id: terms.order_id,
        chain: "base",
        get funding_tx() {
          return txReads++ === 0 ? tx("a") : null;
        },
        get agreement_id() {
          return idReads++ === 0 ? "7" : null;
        },
      };
      const order = {
        terms: { order_id: terms.order_id, chain: "base" },
        funding_tx: tx("a"),
        lock: { agreement_id: "7" },
      };
      expectLockIndexInvalid(() => requireBaseBullOrderLockIndex(sql, hostileRow, order));
    } finally {
      sql.db.close();
    }
  });

  it("rejects throwing getters, prototype-inherited fields, and non-object inputs as BULL_CROSS_RAIL_LOCK_INDEX_INVALID", () => {
    const sql = setupCoLocatedConflict();
    try {
      const validRow = {
        order_id: terms.order_id,
        chain: "base",
        funding_tx: null,
        agreement_id: null,
      };
      const throwingOrder = {
        get terms() {
          throw new Error("hostile terms getter");
        },
      };
      expectLockIndexInvalid(() =>
        requireBaseBullOrderLockIndex(sql, validRow, throwingOrder as never),
      );

      const inheritedRow = Object.create(validRow);
      expectLockIndexInvalid(() =>
        requireBaseBullOrderLockIndex(sql, inheritedRow, {
          terms: { order_id: terms.order_id, chain: "base" },
        }),
      );

      const inheritedOrder = Object.create({ funding_tx: tx("a") });
      inheritedOrder.terms = { order_id: terms.order_id, chain: "base" };
      expectLockIndexInvalid(() =>
        requireBaseBullOrderLockIndex(
          sql,
          { ...validRow, funding_tx: tx("a") },
          inheritedOrder,
        ),
      );

      expectLockIndexInvalid(() =>
        requireBaseBullOrderLockIndex(sql, null as never, null as never),
      );
    } finally {
      sql.db.close();
    }
  });

  it("still accepts valid plain rows and orders with omitted optional fields", () => {
    const sql = setupCoLocatedConflict();
    try {
      expect(() =>
        requireBaseBullOrderLockIndex(
          sql,
          {
            order_id: terms.order_id,
            chain: "base",
            funding_tx: null,
            agreement_id: null,
          },
          {
            terms: { order_id: terms.order_id, chain: "base" },
          },
        ),
      ).not.toThrow();
    } finally {
      sql.db.close();
    }
  });
});
