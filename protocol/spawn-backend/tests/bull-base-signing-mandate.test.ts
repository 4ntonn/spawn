import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers/wallet";
import { Transaction } from "ethers/transaction";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { BaseBullSigningMandates, type BaseBullSigningScope } from "../src/external-work/bull-base-signing-mandate";
import { BullBaseBuyerWalletJournal, type BullBuyerWalletRequest } from "../src/external-work/bull-base-buyer-wallet";
import { BullFundedOrderStore, type BullFundedTerms, type BullOrder } from "../src/external-work/bull-funded-order";
import { prepareBaseBullBuyerTransaction, BULL_BASE_FEE_SIGNER } from "../src/external-work/bull-base-signed";
import { terms, quote } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";
const gas = { nonce: 9007199254740000, gas_limit: "400000", max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" };
const payer = new Wallet("0x" + "42".repeat(32));
const subject = "buyer-session";
function approvals(t: BullFundedTerms) {
  const approve = (role: "buyer" | "seller") => ({ role, owner_id: role + "-owner", installation_id: role === "buyer" ?
    t.buyer_installation : t.seller_installation, wallet: role === "buyer" ? t.payer : t.payee, order_digest: hash(t), receipt_id: role + "-approval" });
  return { buyer: approve("buyer"), seller: approve("seller") };
}
describe("durable exact Base sign-only mandates", () => {
  let directory: string, sql: TestSql, authoritySql: TestSql, orders: BullFundedOrderStore, buyer: BullBaseBuyerWalletJournal,
    mandates: BaseBullSigningMandates<string>, now: number, active: boolean, scope: BaseBullSigningScope, request: BullBuyerWalletRequest;
  let duringResolve: (() => void) | undefined;
  const id = terms.order_id;
  function open() {
    sql = new TestSql(); sql.db.close(); sql.db = new DatabaseSync(join(directory,"wallet.sqlite"));
    authoritySql = new TestSql(); authoritySql.db.close(); authoritySql.db = new DatabaseSync(join(directory,"authority.sqlite"));
    const atomic = <T>(fn: () => T) => sql.transaction(fn);
    orders = new BullFundedOrderStore(sql, atomic, () => now);
    buyer = new BullBaseBuyerWalletJournal(sql, atomic, orders, () => now);
    mandates = new BaseBullSigningMandates(authoritySql, fn=>authoritySql.transaction(fn), orders, {
      resolve: (s, grantId, r) => {
        duringResolve?.();
        return active && s === subject && grantId === scope.grantId && r.request_id === scope.requestId ? scope : null;
      },
      canRevoke: (s, saved) => s === subject && saved.ownerId === "buyer-owner",
    }, () => now, sql);
  }
  function restart() { sql.db.close(); authoritySql.db.close(); open(); }
  function preview(step: "approve"|"fund", nonce = gas.nonce) {
    const body = { order_id: id, order_digest: hash(terms), step, sender: terms.payer,
      unsigned_transaction: prepareBaseBullBuyerTransaction(terms, step, {...gas, nonce}, quote, BULL_BASE_FEE_SIGNER, Math.floor(now/1000)),
      quote_expiry_seconds: quote.expires_at_seconds, additional_fee_bound_wei: "2000", max_gas_cost_wei: terms.max_gas_cost_wei };
    return { ...body, request_id: hash(body) };
  }
  beforeEach(() => {
    now = (quote.expires_at_seconds - 300)*1000; active = true; duringResolve = undefined;
    directory = mkdtempSync(join(tmpdir(),"bull-sign-mandate-")); open(); orders.reserve(terms, approvals(terms));
    request = preview("approve");
    scope = { grantId: "grant-1", ownerId: "buyer-owner", installationId: terms.buyer_installation, hostId: "host-1", epoch: 1,
      requestId: request.request_id, orderDigest: request.order_digest, wallet: terms.payer, enrollmentRef: hash("enrollment"), approvalRef: hash("explicit-review"), expiresAtMs: now+60000 };
  });
  afterEach(() => { sql.db.close(); authoritySql.db.close(); rmSync(directory,{recursive:true,force:true}); });

  it("retains exact independently approved grant across restart and uses existing buyer journal", async () => {
    const grant = mandates.retain(subject, scope.grantId, request);
    expect(grant).toEqual({grantId: scope.grantId, requestId: request.request_id, state:"active"});
    restart();
    expect(mandates.retain(subject, scope.grantId, request)).toEqual(grant);
    const allow = mandates.signOnlyAuthority(subject, scope.grantId);
    expect(Object.keys(allow)).toEqual(["allows"]);
    expect(buyer.prepare(id,"approve",gas,quote,"2000",allow)).toEqual(request);
    const noRpc = vi.fn();
    const signed = await payer.signTransaction(Transaction.from(request.unsigned_transaction));
    const result = await buyer.acceptSignature(id,"approve",signed,allow,noRpc);
    expect(result).toBe(Transaction.from(signed).hash);
    expect(noRpc).not.toHaveBeenCalled();
    restart();
    expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(true);
  });

  it("rejects another subject, owner, installation, host, epoch, wallet, enrollment and approval", () => {
    mandates.retain(subject,scope.grantId,request);
    const allow = mandates.signOnlyAuthority(subject,scope.grantId), initial = scope;
    expect(mandates.signOnlyAuthority("other",scope.grantId).allows(request)).toBe(false);
    for (const change of [{ownerId:"other"}, {installationId:"other"}, {hostId:"other"}, {epoch:2},
      {wallet:terms.payee}, {enrollmentRef:hash("other enrollment")}, {approvalRef:hash("other approval")}, {expiresAtMs:now+120000}]) {
      scope = {...initial,...change}; expect(allow.allows(request)).toBe(false);
      expect(() => mandates.retain(subject,scope.grantId,request)).toThrow("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
    }
    scope = initial; expect(allow.allows(request)).toBe(true);
    active = false; expect(allow.allows(request)).toBe(false);
  });

  it("denies modified request, reprice, role and original nonce substitution", () => {
    mandates.retain(subject,scope.grantId,request);
    const allow = mandates.signOnlyAuthority(subject,scope.grantId);
    for (const r of [preview("fund",gas.nonce+1), preview("approve",gas.nonce+1),
      {...request, additional_fee_bound_wei:"0"}, {...request,sender:terms.payee}]) expect(allow.allows(r)).toBe(false);
    expect(() => buyer.prepare(id,"approve",{...gas,nonce:gas.nonce+1},quote,"2000",allow)).toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(buyer.read(id,"approve")).toBeNull();
  });

  it("rechecks current scope after asynchronous allowance lookup before retaining funding signature", async () => {
    request = preview("fund"); scope = {...scope,requestId:request.request_id};
    mandates.retain(subject,scope.grantId,request);
    const allow = mandates.signOnlyAuthority(subject,scope.grantId);
    buyer.prepare(id,"fund",gas,quote,"2000",allow);
    const signed = await payer.signTransaction(Transaction.from(request.unsigned_transaction));
    await expect(buyer.acceptSignature(id,"fund",signed,allow,async method => {
      if(method==="eth_chainId") return "0x2105";
      if(method==="eth_call") { mandates.revoke(subject,scope.grantId); return "0x"+BigInt(terms.amount_micro).toString(16).padStart(64,"0"); }
      throw Error("unexpected RPC");
    })).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(orders.read(id)?.funding_tx).toBeNull(); restart();
    expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(false);
  });

  it("preserves revocation, disallows duplicate active grant and requires explicit new same-request authority", () => {
    mandates.retain(subject,scope.grantId,request); const previous = scope;
    scope = {...scope,grantId:"grant-2"};
    expect(() => mandates.retain(subject,scope.grantId,request)).toThrow("BULL_WALLET_ORIGINAL_MANDATE_ACTIVE");
    expect(() => mandates.revoke("other",previous.grantId)).toThrow("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
    expect(mandates.revoke(subject,previous.grantId)).toEqual(mandates.revoke(subject,previous.grantId));
    restart(); expect(mandates.retain(subject,scope.grantId,request).state).toBe("active");
    scope = previous;
    expect(() => mandates.retain(subject,scope.grantId,request)).toThrow("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
    expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(false);
  });

  it("expiry is irreversible by replay; new approved grant can bind the same original only", () => {
    mandates.retain(subject,scope.grantId,request); now=scope.expiresAtMs;
    expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(false);
    scope={...scope,expiresAtMs:now+60000};
    expect(() => mandates.retain(subject,scope.grantId,request)).toThrow("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
    scope={...scope,grantId:"grant-new",approvalRef:hash("new approval")};
    expect(mandates.retain(subject,scope.grantId,request).state).toBe("active");
  });

  it("rechecks the persisted grant when a trusted resolver synchronously revokes during authorization", () => {
    mandates.retain(subject,scope.grantId,request);
    duringResolve = () => mandates.revoke(subject,scope.grantId);
    expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(false);
    duringResolve = undefined;
    restart(); expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(false);
  });

  it("retains resolver-triggered revocation after the wallet journal rolls back a denied prepare", () => {
    mandates.retain(subject,scope.grantId,request);
    duringResolve = () => mandates.revoke(subject,scope.grantId);
    expect(() => buyer.prepare(id,"approve",gas,quote,"2000",mandates.signOnlyAuthority(subject,scope.grantId)))
      .toThrow("BULL_WALLET_MANDATE_REQUIRED");
    duringResolve=undefined;
    expect(buyer.read(id,"approve")).toBeNull();
    restart();
    expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(false);
    expect(()=>mandates.retain(subject,scope.grantId,request)).toThrow("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
  });

  it("rejects a co-located authority database even behind a distinct SqlLike wrapper", () => {
    const alias = { exec: sql.exec.bind(sql) };
    expect(()=>new BaseBullSigningMandates(alias,fn=>sql.transaction(fn),orders,{
      resolve:()=>scope,canRevoke:()=>true,
    },()=>now,sql)).toThrow("BULL_WALLET_INDEPENDENT_MANDATE_STORAGE_REQUIRED");
  });

  it("accepts existing owner and installation ID formats", () => {
    const original = orders.read(id)!;
    const t = {...original.terms,buyer_installation:"-buyer_installation"};
    const changed = {...original,terms:t,order_digest:hash(t),approvals:{...original.approvals,
      buyer:{...original.approvals.buyer,owner_id:"_buyer_owner",installation_id:t.buyer_installation,order_digest:hash(t)}}};
    const {request_id:_,...body}=request;
    const adjusted={...body,order_digest:changed.order_digest};
    const req={...adjusted,request_id:hash(adjusted)};
    scope={...scope,ownerId:"_buyer_owner",installationId:t.buyer_installation,requestId:req.request_id,orderDigest:req.order_digest};
    const registry=new BaseBullSigningMandates(authoritySql,fn=>authoritySql.transaction(fn),{read:()=>changed},{
      resolve:()=>scope,canRevoke:()=>true,
    },()=>now,sql);
    registry.retain(subject,scope.grantId,req);
    expect(registry.signOnlyAuthority(subject,scope.grantId).allows(req)).toBe(true);
  });

  it("never treats a stale already-funded original or corrupt retained grant as active", async () => {
    mandates.retain(subject,scope.grantId,request);
    const fund = "0x"+"ab".repeat(32); orders.bindFundingTransaction(id,fund);
    await orders.confirmFunding(id,async()=>({agreement_id:"7",transaction_hash:fund,block_hash:"0x"+"cd".repeat(32),block_number:10}));
    expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(false);
    authoritySql.exec("UPDATE bull_base_sign_only_mandates_v1 SET pin_digest='broken' WHERE grant_id=?",scope.grantId);
    restart(); expect(mandates.signOnlyAuthority(subject,scope.grantId).allows(request)).toBe(false);
    expect(() => mandates.revoke(subject,scope.grantId)).toThrow("BULL_WALLET_MANDATE_CORRUPT");
  });

  it("rejects accessor-backed and prototype-inherited requests without invoking getters or authority.resolve", () => {
    const resolveSpy = vi.fn(() => scope);
    const registry = new BaseBullSigningMandates(authoritySql, fn => authoritySql.transaction(fn), orders, {
      resolve: resolveSpy,
      canRevoke: () => true,
    }, () => now, sql);

    let getterCalls = 0;
    const accessorRequest = { ...request } as BullBuyerWalletRequest;
    Object.defineProperty(accessorRequest, "request_id", {
      enumerable: true,
      get() {
        getterCalls++;
        return request.request_id;
      },
    });
    expect(() => registry.retain(subject, scope.grantId, accessorRequest)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", status: 409 }),
    );
    expect(getterCalls).toBe(0);
    expect(resolveSpy).not.toHaveBeenCalled();

    const { order_id, ...ownFields } = request;
    const inheritedRequest = Object.assign(Object.create({ order_id }), ownFields) as BullBuyerWalletRequest;
    expect(() => registry.retain(subject, scope.grantId, inheritedRequest)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", status: 409 }),
    );
    expect(resolveSpy).not.toHaveBeenCalled();

    registry.retain(subject, scope.grantId, request);
    resolveSpy.mockClear();
    expect(registry.signOnlyAuthority(subject, scope.grantId).allows(accessorRequest)).toBe(false);
    expect(getterCalls).toBe(0);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it("maps throwing canRevoke and invalid clock timestamps in revoke() without corrupting the stored mandate", () => {
    let clock = now;
    let throwOnRevoke = true;
    const registry = new BaseBullSigningMandates(authoritySql, fn => authoritySql.transaction(fn), orders, {
      resolve: () => scope,
      canRevoke: () => {
        if (throwOnRevoke) throw new Error("authority store unavailable");
        return true;
      },
    }, () => clock, sql);

    registry.retain(subject, scope.grantId, request);

    expect(() => registry.revoke(subject, scope.grantId)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", status: 409 }),
    );
    expect(registry.signOnlyAuthority(subject, scope.grantId).allows(request)).toBe(true);

    throwOnRevoke = false;
    clock = 0;
    expect(() => registry.revoke(subject, scope.grantId)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", status: 409 }),
    );
    clock = Number.NaN;
    expect(() => registry.revoke(subject, scope.grantId)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", status: 409 }),
    );

    clock = now;
    expect(registry.signOnlyAuthority(subject, scope.grantId).allows(request)).toBe(true);
    expect(registry.revoke(subject, scope.grantId)).toEqual({
      grantId: scope.grantId,
      requestId: request.request_id,
      state: "revoked",
    });
    expect(registry.signOnlyAuthority(subject, scope.grantId).allows(request)).toBe(false);
  });

  it("rejects invalid clock readings in retain() and verifiedScope() so non-positive or non-integer clocks cannot revive expired mandates", () => {
    let clock = now;
    const registry = new BaseBullSigningMandates(authoritySql, fn => authoritySql.transaction(fn), orders, {
      resolve: () => scope,
      canRevoke: () => true,
    }, () => clock, sql);

    for (const badClock of [0, -1, Number.NEGATIVE_INFINITY, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      clock = badClock;
      expect(() => registry.retain(subject, scope.grantId, request)).toThrow(
        expect.objectContaining({ code: "BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", status: 409 }),
      );
    }

    clock = now;
    registry.retain(subject, scope.grantId, request);
    expect(registry.verifiedScope(subject, scope.grantId, request)).not.toBeNull();

    for (const badClock of [0, -1, Number.NEGATIVE_INFINITY, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      clock = badClock;
      expect(registry.verifiedScope(subject, scope.grantId, request)).toBeNull();
      expect(registry.signOnlyAuthority(subject, scope.grantId).allows(request)).toBe(false);
    }

    clock = now;
    expect(registry.verifiedScope(subject, scope.grantId, request)).not.toBeNull();
  });
});
