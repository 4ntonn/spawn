import { describe, expect, it, vi } from "vitest";
import { DomainError, hash } from "../src/common";
import { BaseBullSigningMandates } from "../src/external-work/bull-base-signing-mandate";
import { BullFundedOrderStore, type BullFundedTerms } from "../src/external-work/bull-funded-order";
import { prepareBaseBullBuyerTransaction, BULL_BASE_FEE_SIGNER } from "../src/external-work/bull-base-signed";
import { terms, quote } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const gas = { nonce: 9007199254740000, gas_limit: "400000", max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" };

function approvals(t: BullFundedTerms) {
  const approve = (role: "buyer" | "seller") => ({
    role,
    owner_id: role + "-owner",
    installation_id: role === "buyer" ? t.buyer_installation : t.seller_installation,
    wallet: role === "buyer" ? t.payer : t.payee,
    order_digest: hash(t),
    receipt_id: role + "-approval",
  });
  return { buyer: approve("buyer"), seller: approve("seller") };
}

describe("BaseBullSigningMandates grantId and hostile-input guards", () => {
  function setup() {
    const now = (quote.expires_at_seconds - 300) * 1000;
    const sql = new TestSql();
    const authoritySql = new TestSql();
    const orders = new BullFundedOrderStore(sql, (fn) => sql.transaction(fn), () => now);
    orders.reserve(terms, approvals(terms));
    const resolve = vi.fn(() => null);
    const canRevoke = vi.fn(() => true);
    const mandates = new BaseBullSigningMandates<string>(
      authoritySql,
      (fn) => authoritySql.transaction(fn),
      orders,
      { resolve, canRevoke },
      () => now,
      sql,
    );
    const body = {
      order_id: terms.order_id,
      order_digest: hash(terms),
      step: "approve" as const,
      sender: terms.payer,
      unsigned_transaction: prepareBaseBullBuyerTransaction(
        terms,
        "approve",
        gas,
        quote,
        BULL_BASE_FEE_SIGNER,
        Math.floor(now / 1000),
      ),
      quote_expiry_seconds: quote.expires_at_seconds,
      additional_fee_bound_wei: "2000",
      max_gas_cost_wei: terms.max_gas_cost_wei,
    };
    const request = { ...body, request_id: hash(body) };
    return { sql, authoritySql, mandates, resolve, canRevoke, request };
  }

  it("rejects non-string and revoked-Proxy grantId in revoke() with typed DomainError instead of raw SQLite TypeError", () => {
    const { sql, authoritySql, mandates } = setup();
    try {
      const revoked = Proxy.revocable({}, {});
      revoked.revoke();

      for (const badGrantId of [{}, Symbol("grant"), true, revoked.proxy]) {
        let caught: unknown;
        try {
          mandates.revoke("buyer-session", badGrantId as unknown as string);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect((caught as DomainError).code).toBe("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
        expect((caught as DomainError).status).toBe(409);
      }
    } finally {
      sql.db.close();
      authoritySql.db.close();
    }
  });

  it("rejects invalid grantId in retain() before invoking authority.resolve", () => {
    const { sql, authoritySql, mandates, resolve, request } = setup();
    try {
      const revoked = Proxy.revocable({}, {});
      revoked.revoke();

      for (const badGrantId of ["", "bad id!", {}, revoked.proxy]) {
        let caught: unknown;
        try {
          mandates.retain("buyer-session", badGrantId as unknown as string, request);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect((caught as DomainError).code).toBe("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
        expect((caught as DomainError).status).toBe(409);
      }
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      sql.db.close();
      authoritySql.db.close();
    }
  });
});
