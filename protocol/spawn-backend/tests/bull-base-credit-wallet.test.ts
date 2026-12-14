import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface } from "ethers/abi";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore, type BullOrder, type BullFundedTerms } from "../src/external-work/bull-funded-order";
import { BullBaseBuyerWalletJournal, type BullBaseBuyerMandate } from "../src/external-work/bull-base-buyer-wallet";
import { BullBaseSettlementWalletJournal, type BullBaseSettlementMandate } from "../src/external-work/bull-base-settlement-wallet";
import { BullBaseCreditWalletJournal, type BullBaseCreditMandate } from "../src/external-work/bull-base-credit-wallet";
import { terms, quote } from "./bull-base-signed-fixtures";
import { deferredPayment } from "./bull-credit-rpc";
import { TestSql } from "./sql";
import { BaseBullSigningMandates, type BaseBullSigningScope } from "../src/external-work/bull-base-signing-mandate";

const payer = new Wallet("0x" + "42".repeat(32));
// Synthetic test keys, unreachable nonces, no external RPC or broadcast.
const gas = { nonce: 9007199254740000, gas_limit: "400000", max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" };
const terminalGas = { ...gas, nonce: gas.nonce + 2, gas_limit: "100000" };
const claimGas = { ...terminalGas, nonce: gas.nonce + 3 };
const id = terms.order_id;
const abi = new Interface(["function claim(address)", "function claimTo(address,address)"]);
function approvals(t: BullFundedTerms): BullOrder["approvals"] {
  const item = (role: "buyer" | "seller") => ({
    role, owner_id: role + "-owner",
    installation_id: role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t), wallet: role === "buyer" ? t.payer : t.payee, receipt_id: role + "-signature",
  });
  return { buyer: item("buyer"), seller: item("seller") };
}
describe("deferred-credit sign-only wallet journal", () => {
  let dir: string, sql: TestSql, now: number, orders: BullFundedOrderStore,
    buyer: BullBaseBuyerWalletJournal, terminal: BullBaseSettlementWalletJournal,
    credit: BullBaseCreditWalletJournal;
  const buyerMandate: BullBaseBuyerMandate = {
    allows: () => true,
    signOnly: r => payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async () => { throw Error("fixture cannot broadcast"); },
  };
  const settlementMandate: BullBaseSettlementMandate = {
    allows: () => true,
    signOnly: r => payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async () => { throw Error("fixture cannot broadcast"); },
  };
  const mandate: BullBaseCreditMandate = {
    allows: () => true, signOnly: r => payer.signTransaction(Transaction.from(r.unsigned_transaction)),
  };
  const pool = { verifyExclusive: async () => true };
  const buyerRpc = async (method: string) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_call") return "0x" + BigInt(terms.amount_micro).toString(16).padStart(64, "0");
    throw Error("unexpected RPC");
  };
  function reopen() {
    sql = new TestSql(); sql.db.close(); sql.db = new DatabaseSync(join(dir, "wallet.sqlite"));
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    orders = new BullFundedOrderStore(sql, tx, () => now);
    buyer = new BullBaseBuyerWalletJournal(sql, tx, orders, () => now);
    terminal = new BullBaseSettlementWalletJournal(sql, tx, () => now);
    credit = new BullBaseCreditWalletJournal(sql, tx, () => now);
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bull-credit-wallet-"));
    now = (quote.expires_at_seconds - 300) * 1000;
    reopen(); orders.reserve(terms, approvals(terms));
  });
  afterEach(() => { sql.db.close(); rmSync(dir, { recursive: true, force: true }); });
  async function defer(blockOffset = 0) {
    buyer.prepare(id, "approve", gas, quote, "2000", buyerMandate);
    await buyer.sign(id, "approve", buyerMandate, buyerRpc);
    buyer.prepare(id, "fund", {...gas, nonce: gas.nonce + 1}, quote, "3000", buyerMandate);
    const funding = await buyer.sign(id, "fund", buyerMandate, buyerRpc);
    await orders.confirmFunding(id, async () => ({
      transaction_hash: funding, block_hash: "0x" + "b".repeat(64), block_number: 20, agreement_id: "21",
    }));
    now = (terms.expires_at_seconds + 1) * 1000;
    terminal.prepare(id, "refund", terminalGas, "7000", settlementMandate);
    await terminal.sign(id, settlementMandate);
    const fixture = deferredPayment(orders.read(id)!, "refund", terms.payer, blockOffset);
    await orders.confirmBaseSettlement(id, fixture.rpc);
    return fixture;
  }
  it("pins the exact self-claim and all four gas reservations; recovers signing after reopening", async () => {
    const f = await defer();
    const request = credit.prepare(id, claimGas, "9000", mandate);
    expect(request).toMatchObject({sender: terms.payer, destination: terms.payer,
      token: terms.token, amount_micro: terms.amount_micro, prior_gas_bound_wei: "912000",
      claim_gas_bound_wei: "109000", aggregate_gas_bound_wei: "1021000"});
    expect(Transaction.from(request.unsigned_transaction).data).toBe(abi.encodeFunctionData("claim", [terms.token]));
    const lost = {...mandate, signOnly: async (r: typeof request) => {
      expect(credit.read(id)?.request.request_id).toBe(request.request_id);
      await mandate.signOnly(r); throw Error("reply lost");
    }};
    await expect(credit.sign(id, lost, pool, f.rpc)).rejects.toThrow("reply lost");
    sql.db.close(); reopen();
    expect(credit.read(id)).toEqual({request, transaction_hash: null});
    expect(() => credit.prepare(id, {...claimGas, nonce: claimGas.nonce+1}, "9000", mandate)).toThrow("BULL_ORIGINAL_CREDIT_WALLET_REQUEST_REQUIRED");
    const h = await credit.sign(id, mandate, pool, f.rpc);
    const never = vi.fn(mandate.signOnly);
    expect(await credit.sign(id, {...mandate, signOnly: never}, pool, f.rpc)).toBe(h);
    expect(never).not.toHaveBeenCalled();
    expect(orders.read(id)?.terminal).toBeNull();
    expect(orders.read(id)?.settlement_check).toBe("credit_unclaimed");
    expect(credit.read(id)?.transaction_hash).toBe(h);
    expect("submit" in credit).toBe(false);
  });
  it("checks canonical history on the ordinary sign path and only invokes the wallet for an exclusive credit", async () => {
    const f = await defer(64_410_952);
    credit.prepare(id, claimGas, "0", mandate);
    const signOnly = vi.fn(mandate.signOnly);
    await expect(credit.sign(id, {...mandate, signOnly}, f.rpc)).rejects.toThrow("BULL_CREDIT_POOL_NOT_EXCLUSIVE");
    expect(signOnly).not.toHaveBeenCalled();
    // A separate fixture view of the same disposition before a claim exists.
    f.history.length = 0;
    await expect(credit.sign(id, {...mandate, signOnly}, f.rpc)).resolves.toMatch(/^0x[0-9a-f]{64}$/);
    expect(signOnly).toHaveBeenCalledTimes(1);
    expect(sql.exec("SELECT through_block FROM bull_credit_history_v1"))
      .toEqual([{through_block: 64_410_952 + 0x25}]);
    expect(orders.read(id)?.terminal).toBeNull();
  });
  it("refuses pooled credit, changed destination, revoked authority, and excess gas before marking a signature", async () => {
    const f = await defer();
    expect(() => credit.prepare(id, claimGas, terms.max_gas_cost_wei, mandate)).toThrow("BULL_AGGREGATE_GAS_LIMIT");
    const req = credit.prepare(id, claimGas, "0", mandate);
    const signOnly = vi.fn(mandate.signOnly);
    await expect(credit.sign(id, {...mandate, signOnly}, {verifyExclusive: async () => false}, f.rpc)).rejects.toThrow("BULL_CREDIT_POOL_NOT_EXCLUSIVE");
    expect(signOnly).not.toHaveBeenCalled();
    let allowed = true;
    const altered = {...mandate, signOnly: async (r: typeof req) => {
      const tx = Transaction.from(r.unsigned_transaction);
      tx.data = abi.encodeFunctionData("claimTo", [terms.token, terms.payee]);
      return payer.signTransaction(tx);
    }};
    await expect(credit.sign(id, altered, pool, f.rpc)).rejects.toThrow("BULL_CREDIT_SIGNATURE_MISMATCH");
    await expect(credit.sign(id, {...mandate, allows: () => allowed, signOnly: async r => {
      const raw = await mandate.signOnly(r); allowed = false; return raw;
    }}, pool, f.rpc)).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(credit.read(id)?.transaction_hash).toBeNull();
    const exclusive = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(credit.sign(id, mandate, {verifyExclusive: exclusive}, f.rpc)).rejects.toThrow("BULL_CREDIT_POOL_NOT_EXCLUSIVE");
    expect(credit.read(id)?.transaction_hash).toBeNull();
  });
  it("retains a cross-order nonce reservation and refuses a new buyer request with that nonce", async () => {
    await defer();
    sql.exec("INSERT INTO bull_buyer_wallet_requests(order_id,step,sender,nonce,body,gas_bound) VALUES(?,?,?,?,?,?)",
      "other-order","approve",terms.payer,claimGas.nonce,"{}","1");
    expect(() => credit.prepare(id, claimGas, "0", mandate)).toThrow("BULL_WALLET_NONCE_RESERVED");
    const req = credit.prepare(id, {...claimGas, nonce: claimGas.nonce+1}, "0", mandate);
    sql.exec("UPDATE bull_credit_wallet_requests SET body=? WHERE order_id=?", JSON.stringify({...req, amount_micro:"1"}),id);
    expect(() => credit.read(id)).toThrow("BULL_CREDIT_WALLET_REQUEST_CORRUPT");
    const { request_id: _requestId, ...creditBody } = req;
    const extraBody = { ...creditBody, signed_bytes: "0xdeadbeef" };
    sql.exec("UPDATE bull_credit_wallet_requests SET body=? WHERE order_id=?",
      JSON.stringify({ ...extraBody, request_id: hash(extraBody) }), id);
    expect(() => credit.read(id)).toThrow("BULL_CREDIT_WALLET_REQUEST_CORRUPT");
  });
  it("prevents a buyer request from reusing a retained credit nonce", () => {
    sql.exec("INSERT INTO bull_credit_wallet_requests(order_id,sender,nonce,body) VALUES(?,?,?,?)",
      "other-order",terms.payer,gas.nonce,"{}");
    expect(() => buyer.prepare(id, "approve", gas, quote, "0", buyerMandate)).toThrow("BULL_WALLET_NONCE_RESERVED");
  });
  it("does not confuse the signed claim hash with a finalized transfer", async () => {
    const f = await defer();
    credit.prepare(id, claimGas, "0", mandate);
    const h = await credit.sign(id, mandate, pool, f.rpc);
    expect((await credit.confirm(id, f.rpc)).terminal).toBeNull();
    // Replay the existing canonical receipt fixture under the actual signed hash,
    // not an arbitrary caller-supplied claim. No chain effect is created.
    const replace = (v: unknown, from: string, to: string): unknown =>
      typeof v === "string" ? (v === from ? to : v) :
      Array.isArray(v) ? v.map(x => replace(x,from,to)) :
      v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k,x]) => [k,replace(x,from,to)])) : v;
    const rpc = async (method: string, params: readonly unknown[]) =>
      replace(await f.rpc(method, replace(params,h,f.claim) as readonly unknown[]),f.claim,h);
    const confirmed = await credit.confirm(id, rpc);
    expect(confirmed.status).toBe("refunded");
    expect(confirmed.terminal?.transaction_hash).toBe(h);
    sql.db.close(); reopen();
    expect((await credit.confirm(id, rpc)).terminal).toEqual(confirmed.terminal);
  });
  it("binds a refund credit claim to its current beneficiary grant and rechecks revocation during pool reads", async () => {
    const f = await defer();
    const request = credit.prepare(id,claimGas,"9000",mandate);
    const scope: BaseBullSigningScope = {
      grantId:"claim-grant",ownerId:"buyer-owner",installationId:terms.buyer_installation,hostId:"buyer-host",epoch:3,
      requestId:request.request_id,orderDigest:request.order_digest,wallet:terms.payer,enrollmentRef:hash("buyer-enroll"),
      approvalRef:hash("claim-approval"),expiresAtMs:now+60000,
    };
    const atomic = <T>(fn: () => T) => sql.transaction(fn);
    const authoritySql=new TestSql();
    try {
    const grants = new BaseBullSigningMandates<string>(authoritySql,fn=>authoritySql.transaction(fn),orders,{
      resolve:s => s==="buyer-owner" ? scope : null,canRevoke:s => s==="buyer-owner",
    },()=>now,sql);
    grants.retain("buyer-owner",scope.grantId,request);
    const gate = grants.signOnlyAuthority("buyer-owner",scope.grantId);
    expect(grants.signOnlyAuthority("seller-owner",scope.grantId).allows(request)).toBe(false);
    const wallet = vi.fn(mandate.signOnly);
    await expect(credit.sign(id,{...gate,signOnly:wallet},{verifyExclusive:async()=>{
      grants.revoke("buyer-owner",scope.grantId); return true;
    }},f.rpc)).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(wallet).not.toHaveBeenCalled();
    expect(credit.read(id)?.transaction_hash).toBeNull();
    expect(orders.read(id)?.settlement_check).toBe("credit_unclaimed");
    } finally { authoritySql.db.close(); }
  });
  it("maps malformed EIP-1559 RLP bytes returned by signOnly to BULL_CREDIT_SIGNATURE_MISMATCH", async () => {
    const f = await defer();
    credit.prepare(id, claimGas, "0", mandate);
    const badMandate: BullBaseCreditMandate = { allows: () => true, signOnly: async () => "0x02ff" };
    await expect(credit.sign(id, badMandate, pool, f.rpc)).rejects.toThrow("BULL_CREDIT_SIGNATURE_MISMATCH");
  });

  it("snapshots gas own data properties once in prepare and rejects getter TOCTOU, null/undefined, extra keys, and hidden/symbol keys", async () => {
    await defer();

    // Mutating gas.nonce getter: on unpatched code, build() reads gas.nonce to build the
    // unsigned tx while prepare() re-reads gas.nonce for requireUnusedBullWalletNonce and
    // SQL INSERT, corrupting the persisted row.
    let reads = 0;
    const toctouGas = {
      gas_limit: claimGas.gas_limit,
      max_fee_per_gas_wei: claimGas.max_fee_per_gas_wei,
      max_priority_fee_per_gas_wei: claimGas.max_priority_fee_per_gas_wei,
      get nonce() {
        reads++;
        return reads <= 5 ? claimGas.nonce : claimGas.nonce + 1;
      },
    };
    expect(() => credit.prepare(id, toctouGas, "0", mandate)).toThrow("BULL_CREDIT_WALLET_GAS_MISMATCH");
    expect(reads).toBe(0);
    expect(credit.read(id)).toBeNull();

    // Throwing getter must be rejected without invoking it.
    let threw = false;
    const throwingGas = {
      gas_limit: claimGas.gas_limit,
      max_fee_per_gas_wei: claimGas.max_fee_per_gas_wei,
      max_priority_fee_per_gas_wei: claimGas.max_priority_fee_per_gas_wei,
      get nonce(): number {
        threw = true;
        throw new Error("getter exploded");
      },
    };
    expect(() => credit.prepare(id, throwingGas, "0", mandate)).toThrow("BULL_CREDIT_WALLET_GAS_MISMATCH");
    expect(threw).toBe(false);

    // Null/undefined, arrays, extra keys, non-enumerable keys, and symbol keys must fail closed.
    const extraGas = { ...claimGas, extra: 1 };
    const hiddenGas = { ...claimGas };
    Object.defineProperty(hiddenGas, "hidden", { value: 1, enumerable: false });
    const symGas = { ...claimGas, [Symbol("s")]: 1 };

    for (const badGas of [null, undefined, [], extraGas, hiddenGas, symGas]) {
      expect(() =>
        credit.prepare(id, badGas as unknown as typeof claimGas, "0", mandate),
      ).toThrow("BULL_CREDIT_WALLET_GAS_MISMATCH");
      expect(credit.read(id)).toBeNull();
    }

    // Valid plain gas control succeeds cleanly.
    const valid = credit.prepare(id, { ...claimGas }, "0", mandate);
    expect(credit.read(id)?.request.request_id).toBe(valid.request_id);
  });
});
