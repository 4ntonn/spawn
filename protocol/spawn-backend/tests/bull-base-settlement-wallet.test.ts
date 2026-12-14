import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore, type BullOrder, type BullFundedTerms } from "../src/external-work/bull-funded-order";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";
import { BullBaseBuyerWalletJournal, type BullBaseBuyerMandate } from "../src/external-work/bull-base-buyer-wallet";
import { BullBaseSettlementWalletJournal, type BullBaseSettlementMandate } from "../src/external-work/bull-base-settlement-wallet";
import { terms, quote } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";
import { BaseBullSigningMandates, type BaseBullSigningScope } from "../src/external-work/bull-base-signing-mandate";

const payer = new Wallet("0x" + "42".repeat(32));
// Fixture only: unreachable nonces, no external RPC or broadcast.
const gas = { nonce: 9007199254740000, gas_limit: "400000", max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" };
const terminalGas = { ...gas, nonce: gas.nonce + 2, gas_limit: "100000" };
const id = terms.order_id;
function approvals(t: BullFundedTerms): BullOrder["approvals"] {
  const item = (role: "buyer" | "seller") => ({
    role, owner_id: role + "-owner",
    installation_id: role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t), wallet: role === "buyer" ? t.payer : t.payee, receipt_id: role + "-signature",
  });
  return { buyer: item("buyer"), seller: item("seller") };
}
describe("durable direct Base Bull settlement", () => {
  let dir: string, sql: TestSql, now: number, orders: BullFundedOrderStore,
    buyer: BullBaseBuyerWalletJournal, journal: BullBaseSettlementWalletJournal;
  const buyerMandate: BullBaseBuyerMandate = {
    allows: () => true,
    signOnly: async r => payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async () => { throw Error("fixture cannot broadcast"); },
  };
  const buyerRpc = async (method: string) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_call") return "0x" + BigInt(terms.amount_micro).toString(16).padStart(64, "0");
    throw Error("unexpected RPC");
  };
  const seen = new Set<string>();
  const rpc = async (method: string, args: readonly unknown[]) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_getTransactionByHash") return seen.has(String(args[0])) ? { hash: args[0] } : null;
    if (method === "eth_call") return "0x";
    throw Error("unexpected RPC");
  };
  const mandate: BullBaseSettlementMandate = {
    allows: () => true,
    signOnly: async r => payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async (_r, raw) => {
      const h = Transaction.from(raw).hash!;
      seen.add(h);
      return h;
    },
  };
  function reopen() {
    sql = new TestSql(); sql.db.close(); sql.db = new DatabaseSync(join(dir, "wallet.sqlite"));
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    orders = new BullFundedOrderStore(sql, tx, () => now);
    buyer = new BullBaseBuyerWalletJournal(sql, tx, orders, () => now);
    journal = new BullBaseSettlementWalletJournal(sql, tx, () => now);
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bull-terminal-"));
    now = (quote.expires_at_seconds - 300) * 1000;
    reopen(); seen.clear(); orders.reserve(terms, approvals(terms));
  });
  afterEach(() => { sql.db.close(); rmSync(dir, { recursive: true, force: true }); });
  async function fund() {
    buyer.prepare(id, "approve", gas, quote, "2000", buyerMandate);
    await buyer.sign(id, "approve", buyerMandate, buyerRpc);
    buyer.prepare(id, "fund", {...gas, nonce: gas.nonce + 1}, quote, "3000", buyerMandate);
    const funding = await buyer.sign(id, "fund", buyerMandate, buyerRpc);
    await orders.confirmFunding(id, async () => ({
      transaction_hash: funding, block_hash: "0x" + "b".repeat(64), block_number: 20, agreement_id: "21",
    }));
    now = (terms.expires_at_seconds + 1) * 1000;
  }
  it("pins one request and hash before effects, reopens after lost signing and submission replies", async () => {
    await fund();
    const request = journal.prepare(id, "refund", terminalGas, "7000", mandate);
    const lostSign = { ...mandate, signOnly: async (r: typeof request) => {
      expect(journal.read(id)?.request.request_id).toBe(r.request_id);
      await mandate.signOnly(r); throw Error("sign reply lost");
    }};
    await expect(journal.sign(id, lostSign)).rejects.toThrow("sign reply lost");
    sql.db.close(); reopen();
    expect(journal.read(id)).toEqual({request, transaction_hash: null});
    expect(() => journal.prepare(id, "refund", {...terminalGas, nonce: terminalGas.nonce + 1}, "7000", mandate)).toThrow("BULL_ORIGINAL_SETTLEMENT_REQUIRED");
    const signed = await journal.sign(id, mandate);
    expect(orders.read(id)?.settlement_intent?.transaction_hash).toBe(signed);
    expect(await journal.sign(id, mandate)).toBe(signed);
    const lostSubmit = {...mandate, submitWithinFeeBound: async (r: typeof request, raw: string) => {
      expect(orders.read(id)?.settlement_intent?.transaction_hash).toBe(signed);
      expect(journal.read(id)?.transaction_hash).toBe(signed);
      await mandate.submitWithinFeeBound(r, raw); throw Error("submit reply lost");
    }};
    await expect(journal.submit(id, lostSubmit, rpc)).rejects.toThrow("submit reply lost");
    sql.db.close(); reopen();
    expect(await journal.observe(id, rpc)).toEqual({transaction_hash: signed, observed: true});
    const never = vi.fn(mandate.submitWithinFeeBound);
    expect(await journal.submit(id, {...mandate, submitWithinFeeBound: never}, rpc)).toBe(signed);
    expect(never).not.toHaveBeenCalled();
    expect(seen.size).toBe(1);
  });
  it("blocks revoked authority after signing or simulation and rejects noncanonical/changed original signatures", async () => {
    await fund();
    const req = journal.prepare(id, "refund", terminalGas, "7000", mandate);
    let allowed = true;
    const gated = {...mandate, allows: () => allowed, signOnly: async (r: typeof req) => {
      const signed = await mandate.signOnly(r); allowed = false; return signed;
    }};
    await expect(journal.sign(id, gated)).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(orders.read(id)?.settlement_intent).toBeNull();
    allowed = true;
    const signed = await journal.sign(id, mandate);
    expect(journal.read(id)?.transaction_hash).toBe(signed);
    expect(() => journal.acceptSignature(id, "0x02", mandate)).toThrow("BULL_ORIGINAL_SETTLEMENT_SIGNATURE_REQUIRED");
    const submit = vi.fn(mandate.submitWithinFeeBound);
    await expect(journal.submit(id, {...mandate, allows: () => allowed, submitWithinFeeBound: submit}, async (m, p) => {
      if (m === "eth_call") allowed = false;
      return rpc(m, p);
    })).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(submit).not.toHaveBeenCalled();
    expect(await journal.observe(id, rpc)).toEqual({transaction_hash: signed, observed: false});
  });
  it("rejects competing buyer reservations and corrupt terminal rows before external effects", async () => {
    await fund();
    // Seed a pre-existing reservation from another order in the trusted storage
    // to exercise the same-database nonce fence without another provider quote.
    sql.exec("INSERT INTO bull_buyer_wallet_requests(order_id,step,sender,nonce,body,gas_bound) VALUES(?,?,?,?,?,?)",
      "other-order", "approve", terms.payer, terminalGas.nonce, "{}", "1");
    expect(() => journal.prepare(id, "refund", terminalGas, "0", mandate)).toThrow("BULL_WALLET_NONCE_RESERVED");
    const req = journal.prepare(id, "refund", {...terminalGas, nonce: terminalGas.nonce + 1}, "7000", mandate);
    sql.exec("UPDATE bull_settlement_wallet_requests SET body=? WHERE order_id=?", JSON.stringify({...req, aggregate_gas_bound_wei: "1"}), id);
    const signOnly = vi.fn(mandate.signOnly);
    await expect(journal.sign(id, {...mandate, signOnly})).rejects.toThrow("BULL_SETTLEMENT_WALLET_REQUEST_CORRUPT");
    expect(signOnly).not.toHaveBeenCalled();
    for (const field of Object.keys(req).filter(key => key !== "request_id")) {
      const body = { ...req } as Record<string, unknown>;
      delete body[field];
      delete body.request_id;
      sql.exec("UPDATE bull_settlement_wallet_requests SET body=? WHERE order_id=?",
        JSON.stringify({ ...body, request_id: hash(body) }), id);
      expect(() => journal.read(id), field).toThrow("BULL_SETTLEMENT_WALLET_REQUEST_CORRUPT");
    }
    // A refund never carries an attestation transaction, even if its hash
    // and all the common fields are internally consistent.
    const withTransaction = { ...req, attestation_transaction_hash: "0x" + "a".repeat(64) } as Record<string, unknown>;
    delete withTransaction.request_id;
    sql.exec("UPDATE bull_settlement_wallet_requests SET body=? WHERE order_id=?",
      JSON.stringify({ ...withTransaction, request_id: hash(withTransaction) }), id);
    expect(() => journal.read(id)).toThrow("BULL_SETTLEMENT_WALLET_REQUEST_CORRUPT");
    const { request_id: _requestId, ...settlementBody } = req;
    const extraBody = { ...settlementBody, signed_bytes: "0xdeadbeef" };
    sql.exec("UPDATE bull_settlement_wallet_requests SET body=? WHERE order_id=?",
      JSON.stringify({ ...extraBody, request_id: hash(extraBody) }), id);
    expect(() => journal.read(id)).toThrow("BULL_SETTLEMENT_WALLET_REQUEST_CORRUPT");
  });
  it("mounts a current exact buyer refund grant without supplying submission authority", async () => {
    await fund();
    const request = journal.prepare(id,"refund",terminalGas,"7000",mandate);
    const scope: BaseBullSigningScope = {
      grantId:"refund-grant",ownerId:"buyer-owner",installationId:terms.buyer_installation,hostId:"buyer-host",epoch:2,
      requestId:request.request_id,orderDigest:request.order_digest,wallet:terms.payer,enrollmentRef:hash("buyer-enroll"),
      approvalRef:hash("refund-approval"),expiresAtMs:now+60000,
    };
    const atomic = <T>(fn: () => T) => sql.transaction(fn);
    const authoritySql=new TestSql();
    try {
    const grants = new BaseBullSigningMandates<string>(authoritySql,fn=>authoritySql.transaction(fn),orders,{
      resolve:s => s==="buyer-owner" ? scope : null,canRevoke:s => s==="buyer-owner",
    },()=>now,sql);
    expect(() => grants.retain("seller-owner",scope.grantId,request)).toThrow("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED");
    grants.retain("buyer-owner",scope.grantId,request);
    const gate = grants.signOnlyAuthority("buyer-owner",scope.grantId);
    const result = await journal.sign(id,{...mandate,...gate,submitWithinFeeBound:async()=>{throw Error("no submission");}});
    expect(orders.read(id)?.settlement_intent?.transaction_hash).toBe(result);
    expect(orders.read(id)?.terminal).toBeNull();
    expect(seen.size).toBe(0);
    grants.revoke("buyer-owner",scope.grantId);
    expect(gate.allows(request)).toBe(false);
    } finally { authoritySql.db.close(); }
  });
  it("blocks a new buyer reservation when another settlement owns that nonce", () => {
    sql.exec("INSERT INTO bull_settlement_wallet_requests(order_id,sender,nonce,body) VALUES(?,?,?,?)",
      "other-order", terms.payer, gas.nonce, "{}");
    expect(() => buyer.prepare(id, "approve", gas, quote, "2000", buyerMandate)).toThrow("BULL_WALLET_NONCE_RESERVED");
    expect(buyer.read(id, "approve")).toBeNull();
  });
  it("rejects prototype-inherited or accessor transaction hashes and non-callable RPC in observe()", async () => {
    await fund();
    journal.prepare(id, "refund", terminalGas, "7000", mandate);
    const signed = await journal.sign(id, mandate);

    const inheritedRpc: BullBaseRpc = async (method) => {
      if (method === "eth_chainId") return "0x2105";
      if (method === "eth_getTransactionByHash") return Object.create({ hash: signed });
      throw Error("unexpected");
    };
    await expect(journal.observe(id, inheritedRpc)).rejects.toMatchObject({
      code: "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED",
      status: 409,
    });

    let getterRan = false;
    const getterRpc: BullBaseRpc = async (method) => {
      if (method === "eth_chainId") return "0x2105";
      if (method === "eth_getTransactionByHash") {
        return {
          get hash() {
            getterRan = true;
            return signed;
          },
        };
      }
      throw Error("unexpected");
    };
    await expect(journal.observe(id, getterRpc)).rejects.toMatchObject({
      code: "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED",
      status: 409,
    });
    expect(getterRan).toBe(false);

    const nonEnumRpc: BullBaseRpc = async (method) => {
      if (method === "eth_chainId") return "0x2105";
      if (method === "eth_getTransactionByHash") {
        const obj = {};
        Object.defineProperty(obj, "hash", { value: signed, enumerable: false });
        return obj;
      }
      throw Error("unexpected");
    };
    await expect(journal.observe(id, nonEnumRpc)).rejects.toMatchObject({
      code: "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED",
      status: 409,
    });

    await expect(journal.observe(id, null as unknown as BullBaseRpc)).rejects.toMatchObject({
      code: "BULL_BASE_CHAIN_REQUIRED",
      status: 409,
    });

    const revoked = Proxy.revocable({ hash: signed }, {});
    revoked.revoke();
    const revokedProxyRpc: BullBaseRpc = async (method) => {
      if (method === "eth_chainId") return "0x2105";
      if (method === "eth_getTransactionByHash") return revoked.proxy;
      throw Error("unexpected");
    };
    await expect(journal.observe(id, revokedProxyRpc)).rejects.toMatchObject({
      code: "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED",
      status: 409,
    });

    const throwingChainRpc: BullBaseRpc = async () => {
      throw new Error("rpc offline");
    };
    await expect(journal.observe(id, throwingChainRpc)).rejects.toMatchObject({
      code: "BULL_BASE_CHAIN_REQUIRED",
      status: 409,
    });

    const throwingTxRpc: BullBaseRpc = async (method) => {
      if (method === "eth_chainId") return "0x2105";
      throw new Error("tx lookup offline");
    };
    await expect(journal.observe(id, throwingTxRpc)).rejects.toMatchObject({
      code: "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED",
      status: 409,
    });
  });
});
