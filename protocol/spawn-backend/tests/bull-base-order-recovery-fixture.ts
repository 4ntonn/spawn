import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "ethers/transaction";
import { HDNodeWallet, Wallet } from "ethers/wallet";
import { Interface } from "ethers/abi";
import { expect, vi } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore, type BullFundedTerms } from "../src/external-work/bull-funded-order";
import { BullBaseBuyerWalletJournal } from "../src/external-work/bull-base-buyer-wallet";
import { BullBaseAttestationWalletJournal } from "../src/external-work/bull-base-attestation-reservation";
import { BullBaseSettlementWalletJournal } from "../src/external-work/bull-base-settlement-wallet";
import { BullBaseCreditWalletJournal } from "../src/external-work/bull-base-credit-wallet";
import { BullBaseOrderRecoveryJournal, type BullBaseRecoverySlot } from "../src/external-work/bull-base-order-recovery";
import type { BaseBullOriginalWalletEntry } from "../src/external-work/bull-base-original-revert";
import { discoverBaseBullSettlement, type BullBaseRpc } from "../src/external-work/bull-base-funding";
import { terms, quote } from "./bull-base-signed-fixtures";
import { attestationFixture } from "./bull-base-attestation-fixture";
import { deferredPayment } from "./bull-credit-rpc";
import { TestSql } from "./sql";

export const payer = new Wallet("0x" + "42".repeat(32));
// Synthetic keys, unreachable nonces and bounded synthetic RPC only.
export const gas = { nonce: 9007199254740000, gas_limit: "400000",
  max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" };
export const id = terms.order_id;
export const q = (n: number | bigint) => "0x" + n.toString(16);
export const word = (n: number | bigint) => "0x" + n.toString(16).padStart(64, "0");

function approvals(t: BullFundedTerms) {
  const item = (role: "buyer" | "seller") => ({ role, owner_id: role + "-owner",
    installation_id: role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t), wallet: role === "buyer" ? t.payer : t.payee, receipt_id: role + "-receipt" });
  return { buyer: item("buyer"), seller: item("seller") };
}

export function walletFixture() {
  const dir = mkdtempSync(join(tmpdir(), "bull-order-recovery-"));
  let now = (quote.expires_at_seconds - 300) * 1000;
  let allowed = true;
  const mandate = {
    allows: vi.fn(() => allowed),
    signOnly: vi.fn((request: { unsigned_transaction: string }) =>
      payer.signTransaction(Transaction.from(request.unsigned_transaction))),
    submitWithinFeeBound: vi.fn(async () => { throw Error("No broadcast in recovery fixture"); }),
  };
  function open() {
    const sql = new TestSql(); sql.db.close(); sql.db = new DatabaseSync(join(dir, "wallet.sqlite"));
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    const orders = new BullFundedOrderStore(sql, tx, () => now);
    const buyer = new BullBaseBuyerWalletJournal(sql, tx, orders, () => now);
    const attest = new BullBaseAttestationWalletJournal(sql, tx, () => now);
    const settlement = new BullBaseSettlementWalletJournal(sql, tx, () => now);
    const credit = new BullBaseCreditWalletJournal(sql, tx, () => now);
    const recovery = new BullBaseOrderRecoveryJournal(sql, tx);
    return { sql, tx, orders, buyer, attest, settlement, credit, recovery };
  }
  let mounted = open();
  let attestationChain: ReturnType<typeof attestationFixture> | null = null;
  mounted.orders.reserve(terms, approvals(terms));
  async function buyerOriginal(step: "approve" | "fund", signed = true, gasLimit = gas.gas_limit) {
    const request = mounted.buyer.prepare(id, step, { ...gas, nonce: gas.nonce + (step === "fund" ? 1 : 0), gas_limit: gasLimit },
      quote, step === "fund" ? "3000" : "2000", mandate);
    if (signed) await mounted.buyer.sign(id, step, mandate, async method => {
      if (method === "eth_chainId") return "0x2105";
      if (method === "eth_call") return word(step === "approve" ? 0 : BigInt(terms.amount_micro));
      throw Error("Unexpected buyer RPC " + method);
    });
    return request;
  }
  async function funded() {
    await buyerOriginal("approve"); await buyerOriginal("fund");
    const funding = mounted.buyer.read(id, "fund")!.transaction_hash!;
    await mounted.orders.confirmFunding(id, async () => ({ transaction_hash: funding,
      block_hash: "0x" + "bb".repeat(32), block_number: 20, agreement_id: "21" }));
  }
  async function settlementOriginal() {
    await funded(); now = (terms.expires_at_seconds + 1) * 1000;
    const request = mounted.settlement.prepare(id, "refund", { ...gas, nonce: gas.nonce + 2, gas_limit: "100000" }, "7000", mandate);
    await mounted.settlement.sign(id, mandate);
    return request;
  }
  async function claimOriginal() {
    await settlementOriginal();
    const fixture = deferredPayment(mounted.orders.read(id)!, "refund", terms.payer);
    await mounted.orders.confirmBaseSettlement(id, fixture.rpc);
    const request = mounted.credit.prepare(id, { ...gas, nonce: gas.nonce + 3, gas_limit: "100000" }, "9000", mandate);
    await mounted.credit.sign(id, mandate, { verifyExclusive: async () => true }, fixture.rpc);
    return request;
  }
  async function attestOriginal() {
    // Historical buyer rows supply the synthetic arbiter's preconditions. The
    // attestation under test is created and signed through the production API.
    const initial = attestationFixture();
    const signed = async (step: "approve" | "fund") => Transaction.from(await payer.signTransaction(
      Transaction.from({ ...Transaction.from(initial.journal.read(id, step).request.unsigned_transaction).toJSON(),
        nonce: gas.nonce + (step === "fund" ? 1 : 0) })));
    const fund = await signed("fund");
    const f = attestationFixture(fund.hash!);
    attestationChain = f;
    now = f.now * 1000;
    mounted.sql.exec("UPDATE bull_funded_orders SET funding_tx=?,agreement_id=?,body=? WHERE order_id=?",
      f.order.funding_tx, f.order.lock!.agreement_id, JSON.stringify(f.order), id);
    mounted.sql.exec("INSERT INTO bull_order_work_receipts(order_id,revision,kind,body) VALUES(?,?,?,?)",
      id, 1, "review", JSON.stringify(f.order.review));
    for (const step of ["approve", "fund"] as const) {
      const tx = step === "fund" ? fund : await signed(step);
      const { request_id: _, ...body } = f.journal.read(id, step).request;
      const revised = { ...body, unsigned_transaction: tx.unsignedSerialized };
      const request = { ...revised, request_id: hash(revised) };
      mounted.sql.exec("INSERT INTO bull_buyer_wallet_requests(order_id,step,sender,nonce,body,gas_bound,signed,tx_hash) VALUES(?,?,?,?,?,?,?,?)",
        id, step, f.terms.payer, tx.nonce, JSON.stringify(request), "80100", tx.serialized, tx.hash);
      if (step === "fund") mounted.sql.exec("INSERT INTO bull_attestation_fee_coverage(order_id,funding_request_id) VALUES(?,?)", id, request.request_id);
    }
    const request = await mounted.attest.prepare(id, { ...gas, nonce: gas.nonce + 2, gas_limit: "80000" }, "100", mandate, f.rpc);
    mounted.attest.acceptSignature(id, await f.arbiter.signTransaction(Transaction.from(request.unsigned_transaction)), mandate);
    return request;
  }
  const original = (slot: BullBaseRecoverySlot): BaseBullOriginalWalletEntry => {
    const value = slot === "approve" || slot === "fund" ? mounted.buyer.read(id, slot)
      : slot === "attest" ? mounted.attest.read(id)
      : slot === "settlement" ? mounted.settlement.read(id) : mounted.credit.read(id);
    expect(value).not.toBeNull(); return value!;
  };
  const raw = (slot: BullBaseRecoverySlot) => {
    const table = slot === "approve" || slot === "fund" ? "bull_buyer_wallet_requests"
      : slot === "attest" ? "bull_attestation_wallet_requests"
      : slot === "settlement" ? "bull_settlement_wallet_requests" : "bull_credit_wallet_requests";
    const query = "SELECT signed FROM " + table + " WHERE order_id=?" + (slot === "approve" || slot === "fund" ? " AND step=?" : "");
    const row = [...mounted.sql.exec<{ signed: string }>(query, id, ...(slot === "approve" || slot === "fund" ? [slot] : []))][0];
    return row.signed;
  };
  return { get mounted() { return mounted; }, mandate, buyerOriginal, funded, settlementOriginal,
    claimOriginal, attestOriginal, original, raw,
    get attestationChain() { return attestationChain; },
    revoke: () => { allowed = false; mandate.allows.mockClear(); mandate.signOnly.mockClear(); },
    expire: () => { now = (terms.expires_at_seconds + 1000) * 1000; },
    reopen: () => { mounted.sql.db.close(); mounted = open(); return mounted; },
    close: () => { mounted.sql.db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

export function revertedOriginal(raw: string) {
  const tx = Transaction.from(raw), blockHash = "0x" + "cd".repeat(32), finalHash = "0x" + "ef".repeat(32);
  const receipt = { transactionHash: tx.hash, blockHash, blockNumber: "0x30", transactionIndex: "0x0",
    from: tx.from!.toLowerCase(), to: tx.to!.toLowerCase(), type: "0x2", status: "0x0", logs: [],
    gasUsed: q(30000), effectiveGasPrice: "0x1", l1Fee: "0x64" };
  const mined = { hash: tx.hash, blockHash, blockNumber: "0x30", transactionIndex: "0x0",
    from: receipt.from, to: receipt.to, input: tx.data, value: q(tx.value), chainId: "0x2105", type: "0x2",
    nonce: q(tx.nonce), gas: q(tx.gasLimit), maxFeePerGas: q(tx.maxFeePerGas!), maxPriorityFeePerGas: q(tx.maxPriorityFeePerGas!),
    accessList: [], r: tx.signature!.r, s: tx.signature!.s, v: q(tx.signature!.yParity) };
  const block = { hash: blockHash, number: "0x30", baseFeePerGas: "0x1", transactions: [tx.hash] };
  const final = { hash: finalHash, number: "0x40" };
  function rpc(change?: (method: string, args: readonly unknown[], value: unknown) => unknown | Promise<unknown>): BullBaseRpc {
    return vi.fn(async (method, args) => {
      let value: unknown;
      if (method === "eth_chainId") value = "0x2105";
      else if (method === "eth_getTransactionReceipt") { expect(args).toEqual([tx.hash]); value = receipt; }
      else if (method === "eth_getTransactionByHash") { expect(args).toEqual([tx.hash]); value = mined; }
      else if (method === "eth_getBlockByNumber") value = args[0] === "0x30" ? block : final;
      else if (method === "eth_call") value = word(25);
      else throw Error("Unexpected or non-read-only RPC: " + method);
      return change ? change(method, args, value) : structuredClone(value);
    });
  }
  return { receipt, block, mined, final, rpc,
    sources: (change?: Parameters<typeof rpc>[0]) => [{ id: "node-a", rpc: rpc(change) }, { id: "node-b", rpc: rpc(change) }] as const };
}

/** Replay the recorded third-party refund with only the historical funding hash
 * transposed onto an offline signed buyer original. No chain call is made. */
export async function permissionlessRefundFixture(f: ReturnType<typeof walletFixture>) {
  const samples = JSON.parse(readFileSync(new URL("./fixtures/bull-permissionless-anvil.json", import.meta.url), "utf8")) as Array<{
    terms: BullFundedTerms; kind: string; deferred: boolean; funding_tx: string; terminal_tx: string;
    calls: [string, unknown[], unknown][];
  }>;
  const sample = samples.find(value => value.kind === "refund" && !value.deferred)!;
  const terms = sample.terms, id = terms.order_id;
  const payer = HDNodeWallet.fromPhrase("test test test test test test test test test test test junk");
  expect(payer.address.toLowerCase()).toBe(terms.payer);
  const sql = f.mounted.sql, tx = <T>(fn: () => T) => sql.transaction(fn);
  let now = (terms.expires_at_seconds - 100) * 1000;
  const orders = new BullFundedOrderStore(sql, tx, () => now);
  const settlement = new BullBaseSettlementWalletJournal(sql, tx, () => now);
  orders.reserve(terms, approvals(terms));
  const abi = new Interface(["function approve(address,uint256)"]);
  let funding = "";
  for (const step of ["approve", "fund"] as const) {
    const unsigned = Transaction.from({ type: 2, chainId: 8453, nonce: gas.nonce + (step === "fund" ? 1 : 0),
      to: step === "approve" ? terms.token : terms.contract,
      data: step === "approve" ? abi.encodeFunctionData("approve", [terms.contract, terms.amount_micro]) : "0x",
      value: 0, gasLimit: 100000, maxFeePerGas: 1, maxPriorityFeePerGas: 0, accessList: [] });
    const signed = Transaction.from(await payer.signTransaction(unsigned));
    const body = { order_id: id, order_digest: hash(terms), step, sender: terms.payer,
      unsigned_transaction: unsigned.unsignedSerialized, quote_expiry_seconds: terms.expires_at_seconds,
      additional_fee_bound_wei: "100", max_gas_cost_wei: terms.max_gas_cost_wei };
    const request = { ...body, request_id: hash(body) };
    sql.exec("INSERT INTO bull_buyer_wallet_requests(order_id,step,sender,nonce,body,gas_bound,signed,tx_hash) VALUES(?,?,?,?,?,?,?,?)",
      id, step, terms.payer, unsigned.nonce, JSON.stringify(request), "100100", signed.serialized, signed.hash);
    if (step === "fund") {
      funding = signed.hash!;
      sql.exec("INSERT INTO bull_attestation_fee_coverage(order_id,funding_request_id) VALUES(?,?)", id, request.request_id);
    }
  }
  const transpose = (value: unknown, from: string, to: string): unknown => typeof value === "string" ? value === from ? to : value
    : Array.isArray(value) ? value.map(item => transpose(item, from, to))
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, transpose(item, from, to)])) : value;
  const rpc: BullBaseRpc = async (method, params) => {
    const original = transpose(params, funding, sample.funding_tx);
    const found = sample.calls.find(([name, args]) => name === method && JSON.stringify(args) === JSON.stringify(original));
    if (!found) throw Error("Unrecorded permissionless RPC " + method + " " + JSON.stringify(params));
    return transpose(structuredClone(found[2]), sample.funding_tx, funding);
  };
  orders.bindFundingTransaction(id, funding);
  const observed = await discoverBaseBullSettlement(terms, funding, rpc);
  expect(observed?.observed.receipt.transaction_hash).toBe(sample.terminal_tx);
  await orders.confirmFunding(id, async () => observed!.lock);
  now = (terms.expires_at_seconds + 100) * 1000;
  const mandate = { allows: () => true,
    signOnly: (request: { unsigned_transaction: string }) => payer.signTransaction(Transaction.from(request.unsigned_transaction)),
    submitWithinFeeBound: async () => { throw Error("No send in historical recovery"); } };
  const request = settlement.prepare(id, "refund", { ...gas, nonce: gas.nonce + 2, gas_limit: "100000" }, "100", mandate);
  const raw = await mandate.signOnly(request);
  settlement.acceptSignature(id, raw, mandate);
  return { id, orders, rpc, raw, terminal: sample.terminal_tx };
}
