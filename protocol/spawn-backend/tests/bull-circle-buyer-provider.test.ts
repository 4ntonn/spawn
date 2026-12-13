import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore, type BullFundedTerms } from "../src/external-work/bull-funded-order";
import { BullBaseBuyerWalletJournal } from "../src/external-work/bull-base-buyer-wallet";
import { CircleBuyerChallengeJournal, type CircleBuyerScope } from "../src/external-work/bull-circle-buyer-challenge";
import { CircleBuyerSignOnlyProvider } from "../src/external-work/bull-circle-buyer-provider";
import { terms, quote } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const gas = { nonce: 9007199254740000, gas_limit: "400000", max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" };
const authority = { allows: () => true };
function approvals(t: BullFundedTerms) {
  const approval = (role: "buyer" | "seller") => ({
    role, owner_id: role + "-owner", installation_id: role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t), wallet: role === "buyer" ? t.payer : t.payee, receipt_id: role + "-signature",
  });
  return { buyer: approval("buyer"), seller: approval("seller") };
}

describe("CircleBuyerSignOnlyProvider credentials snapshot", () => {
  let directory: string, sql: TestSql, buyer: BullBaseBuyerWalletJournal,
    challenges: CircleBuyerChallengeJournal<string>, orders: BullFundedOrderStore, now: number,
    scope: CircleBuyerScope;
  const id = terms.order_id;
  const subject = "authenticated-buyer";

  beforeEach(() => {
    now = (quote.expires_at_seconds - 300) * 1000;
    scope = {
      ownerId: "buyer-owner", installationId: terms.buyer_installation, hostId: "host",
      epoch: 7, mandateId: "grant-1", providerUserId: "circle-user",
      walletId: "c4d1da72-111e-4d52-bdbf-2e74a2d803d4", walletAddress: terms.payer,
      accountType: "EOA", blockchain: "EVM",
    };
    directory = mkdtempSync(join(tmpdir(), "bull-circle-provider-"));
    sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(join(directory, "wallet.sqlite"));
    orders = new BullFundedOrderStore(sql, cb => sql.transaction(cb), () => now);
    buyer = new BullBaseBuyerWalletJournal(sql, cb => sql.transaction(cb), orders, () => now);
    challenges = new CircleBuyerChallengeJournal(sql, cb => sql.transaction(cb), buyer, {
      resolve: (s, req) => s === subject && req.sender === scope.walletAddress ? scope : null,
    }, () => now);
    orders.reserve(terms, approvals(terms));
    buyer.prepare(id, "approve", gas, quote, "2000", authority);
  });

  afterEach(() => {
    sql.db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("rejects accessor-backed and prototype-inherited credentials without invoking getters or dispatching fetch", async () => {
    const fetchSpy = vi.fn(async () => Response.json({}));
    let apiKeyReads = 0;
    const mutatingCreds = { userToken: "fixture-user-token-not-real" } as { apiKey: string; userToken: string };
    Object.defineProperty(mutatingCreds, "apiKey", {
      enumerable: true,
      get() {
        return ++apiKeyReads === 1 ? "fixture-api-key-not-real" : "bad\r\nheader";
      },
    });
    const mutatingProvider = new CircleBuyerSignOnlyProvider(challenges, {
      credentials: () => mutatingCreds,
      fetch: fetchSpy,
    });
    await expect(mutatingProvider.create(subject, id, "approve")).rejects.toThrow(
      expect.objectContaining({ code: "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", status: 409 }),
    );
    expect(apiKeyReads).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    const throwingCreds = { apiKey: "fixture-api-key-not-real" } as { apiKey: string; userToken: string };
    Object.defineProperty(throwingCreds, "userToken", {
      enumerable: true,
      get() { throw new Error("secret-getter-boom"); },
    });
    const throwingProvider = new CircleBuyerSignOnlyProvider(challenges, {
      credentials: () => throwingCreds,
      fetch: fetchSpy,
    });
    await expect(throwingProvider.create(subject, id, "approve")).rejects.toThrow(
      expect.objectContaining({ code: "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", status: 409 }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    const inheritedCreds = Object.assign(
      Object.create({ apiKey: "fixture-api-key-not-real" }),
      { userToken: "fixture-user-token-not-real" },
    ) as { apiKey: string; userToken: string };
    const inheritedProvider = new CircleBuyerSignOnlyProvider(challenges, {
      credentials: () => inheritedCreds,
      fetch: fetchSpy,
    });
    await expect(inheritedProvider.create(subject, id, "approve")).rejects.toThrow(
      expect.objectContaining({ code: "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", status: 409 }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
