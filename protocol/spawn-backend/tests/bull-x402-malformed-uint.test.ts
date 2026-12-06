import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { bullHireChains } from "../src/external-work/bull-hire";
import {
  BullX402NonceJournal,
  type BullX402Offer,
} from "../src/external-work/bull-x402-nonce";
import { TestSql } from "./sql";

// Zod 4 still runs a later .refine() after .regex() failed on the same
// string, so the uint256 bound must not hand malformed text to BigInt.
const n = "nonce_original_01";
const initial = 1796371000;
const auth = { allows: () => true };
const addr = (a: string) => "0x" + a.repeat(40);
const txHash = (a: string) => "0x" + a.repeat(64);
const malformed = ["1.25", "abc", "", "1e3", " 1", "0x10", "-1"];

function offer(amount = "25000000"): BullX402Offer {
  return {
    request_id: "request-1",
    buyer_installation: "buyer",
    seller_installation: "seller",
    payer: addr("1"),
    service_revision: hash("service"),
    request_digest: hash("exact request"),
    issued_at_seconds: initial,
    expires_at_seconds: initial + 3600,
    requirements: {
      scheme: "bull-agreement",
      network: "eip155:8453",
      asset: bullHireChains.base.token,
      amount,
      payTo: addr("2"),
      maxTimeoutSeconds: 3600,
      extra: {
        nonce: n,
        arbiter: addr("3"),
        windowSeconds: 3600,
        maxWindowSeconds: 86400,
        resource: hash("resource"),
      },
    },
  };
}

function fixture() {
  const sql = new TestSql();
  const journal = new BullX402NonceJournal(
    sql,
    (fn) => sql.transaction(fn),
    () => initial * 1000,
  );
  return { sql, journal };
}

function refusal(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

describe("Bull x402 nonce journal malformed uint input", () => {
  it.each(malformed)("refuses offer amount %j with a typed error", (amount) => {
    const f = fixture();
    try {
      const error = refusal(() => f.journal.issue(offer(amount), auth));
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({
        code: "BULL_X402_INVALID_INPUT",
        status: 409,
      });
      expect(f.journal.read(n, auth)).toBeNull();
    } finally {
      f.sql.db.close();
    }
  });

  it.each(malformed)(
    "refuses candidate agreement_id %j with a typed error",
    (agreement_id) => {
      const f = fixture();
      try {
        const issued = f.journal.issue(offer(), auth);
        const error = refusal(() =>
          f.journal.reserve(
            {
              nonce: n,
              offer_digest: issued.offer_digest,
              candidate: {
                agreement_id,
                funding_transaction_hash: txHash("a"),
              },
            },
            auth,
          ),
        );
        expect(error).toBeInstanceOf(DomainError);
        expect(error).toMatchObject({
          code: "BULL_X402_INVALID_INPUT",
          status: 409,
        });
        expect(f.journal.read(n, auth)?.candidate).toBeNull();
      } finally {
        f.sql.db.close();
      }
    },
  );

  it("keeps the uint256 bound exact", () => {
    const f = fixture();
    try {
      const max = ((1n << 256n) - 1n).toString();
      const issued = f.journal.issue(offer(max), auth);
      expect(issued.offer.requirements.amount).toBe(max);
      const error = refusal(() =>
        f.journal.reserve(
          {
            nonce: n,
            offer_digest: issued.offer_digest,
            candidate: {
              agreement_id: (1n << 256n).toString(),
              funding_transaction_hash: txHash("a"),
            },
          },
          auth,
        ),
      );
      expect(error).toMatchObject({ code: "BULL_X402_INVALID_INPUT" });
      expect(
        f.journal.reserve(
          {
            nonce: n,
            offer_digest: issued.offer_digest,
            candidate: { agreement_id: max, funding_transaction_hash: txHash("a") },
          },
          auth,
        ).candidate?.agreement_id,
      ).toBe(max);
    } finally {
      f.sql.db.close();
    }
  });
});
