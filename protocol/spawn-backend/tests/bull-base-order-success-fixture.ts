import { expect, vi } from "vitest";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";
import type { BullOrder } from "../src/external-work/bull-funded-order";
import { id, q, revertedOriginal, walletFixture, word } from "./bull-base-order-recovery-fixture";
import { deferredPayment } from "./bull-credit-rpc";

type Change = (method: string, args: readonly unknown[], value: unknown) => unknown | Promise<unknown>;
const encode = (...values: (number | string)[]) => "0x" + values.map(value => BigInt(value).toString(16).padStart(64, "0")).join("");

/** Synthetic chain reads around the actual locally signed wallet envelope. The
 * optional business RPC supplies canonical logs used by the existing verifiers. */
export async function successfulOriginal(raw: string, business?: BullBaseRpc) {
  const base = revertedOriginal(raw);
  const receipt = { ...base.receipt, status: "0x1", logs: [] as unknown[] };
  const block = { ...base.block, timestamp: "0x60" }, final = { ...base.final, timestamp: "0x70" };
  if (business) {
    const positive = await business("eth_getTransactionReceipt", [receipt.transactionHash]);
    expect(positive).not.toBeNull();
    Object.assign(receipt, positive, { from: base.receipt.from, to: base.receipt.to,
      type: "0x2", gasUsed: base.receipt.gasUsed, effectiveGasPrice: "0x1", l1Fee: "0x64" });
    Object.assign(block, await business("eth_getBlockByNumber", [receipt.blockNumber, false]));
    Object.assign(final, await business("eth_getBlockByNumber", ["finalized", false]));
  }
  const mined = { ...base.mined, blockHash: receipt.blockHash, blockNumber: receipt.blockNumber,
    transactionIndex: receipt.transactionIndex };
  const rpc = (change?: Change): BullBaseRpc => vi.fn(async (method, args) => {
    let value: unknown;
    if (method === "eth_chainId") value = "0x2105";
    else if (method === "eth_getTransactionReceipt" && args[0] === receipt.transactionHash) value = receipt;
    else if (method === "eth_getTransactionByHash" && args[0] === receipt.transactionHash) value = mined;
    else if (method === "eth_getBlockByNumber" && args[0] === block.number) value = block;
    else if (method === "eth_getBlockByNumber" && (args[0] === "finalized" || args[0] === final.number)) value = final;
    else if (method === "eth_call" && (args[0] as { to?: string }).to === "0x420000000000000000000000000000000000000f") value = word(25);
    else if (business) value = await business(method, args);
    else throw Error("Unexpected or non-read-only success RPC: " + method);
    const cloned = structuredClone(value);
    return change ? change(method, args, cloned) : cloned;
  });
  return { receipt, block, final, mined, rpc,
    sources: (change?: Change) => [{ id: "node-a", rpc: rpc(change) }, { id: "node-b", rpc: rpc(change) }] as const };
}

/** This runs confirmBaseFunding's actual canonical lock/log/state verifier. */
export async function fundingSuccess(f: ReturnType<typeof walletFixture>) {
  await f.buyerOriginal("approve"); await f.buyerOriginal("fund");
  const order = f.mounted.orders.read(id)!;
  const terms = order.terms, tx = f.original("fund").transaction_hash!;
  const hash = "0x" + "b1".repeat(32), finalHash = "0x" + "b2".repeat(32), headHash = "0x" + "b3".repeat(32);
  const meta = { transactionHash: tx, blockHash: hash };
  const canonical = { hash, number: "0x14", timestamp: q(terms.expires_at_seconds - 320), transactions: [tx] };
  const final = { hash: finalHash, number: "0x18", timestamp: q(terms.expires_at_seconds - 310) };
  const head = { hash: headHash, number: "0x1a", timestamp: q(terms.expires_at_seconds - 300) };
  const receipt = { ...meta, from: terms.payer, to: terms.contract, status: "0x1",
    blockNumber: canonical.number, transactionIndex: "0x0", logs: [
      { ...meta, address: terms.contract, topics: [
        "0x2fb6abb752f03c515bec9dcf9ac7f931bb63cdf1d23d2b1db65811034e38c7d0", encode(21), encode(terms.payer), encode(terms.payee)],
        data: encode(terms.token, terms.amount_micro, terms.expires_at_seconds, terms.terms_hash) },
      { ...meta, address: terms.token, topics: [
        "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", encode(terms.payer), encode(terms.contract)],
        data: encode(terms.amount_micro) },
    ] };
  const rpc: BullBaseRpc = async (method, args) => {
    if (method === "eth_getTransactionReceipt" && args[0] === tx) return receipt;
    if (method === "eth_getBlockByNumber") {
      if (args[0] === canonical.number) return canonical;
      if (args[0] === "finalized" || args[0] === final.number) return final;
      if (args[0] === "latest") return head;
    }
    if (method === "eth_call") {
      expect(args[1]).toEqual({ blockHash: headHash, requireCanonical: true });
      const call = args[0] as { to: string; data: string };
      expect(call.to).toBe(terms.contract);
      if (call.data === "0xd5a7420d" + encode(21).slice(2))
        return encode(terms.payer, terms.payee, terms.token, terms.amount_micro, terms.expires_at_seconds, 1, terms.terms_hash);
      if (call.data === "0x3c5da3e1" + encode(21).slice(2)) return encode(32, 1, 32, 1, terms.arbiter, 128, 0, 0);
      if (call.data === "0x1845a4af" + encode(21, 0).slice(2)) return encode(0);
    }
    throw Error("Unexpected funding proof RPC " + method);
  };
  return successfulOriginal(f.raw("fund"), rpc);
}

export async function attestationSuccess(f: ReturnType<typeof walletFixture>) {
  await f.attestOriginal();
  const chain = f.attestationChain!;
  chain.mine(f.original("attest").transaction_hash!);
  return successfulOriginal(f.raw("attest"), chain.rpc);
}

function replace(value: unknown, from: string, to: string): unknown {
  if (typeof value === "string") return value === from ? to : value;
  if (Array.isArray(value)) return value.map(item => replace(item, from, to));
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, replace(item, from, to)]));
  return value;
}

export async function claimSuccess(f: ReturnType<typeof walletFixture>) {
  await f.claimOriginal();
  const order: BullOrder = f.mounted.orders.read(id)!;
  const proof = deferredPayment(order, "refund", order.terms.payer);
  const hash = f.original("claim").transaction_hash!;
  const rpc: BullBaseRpc = async (method, args) => replace(
    await proof.rpc(method, replace(args, hash, proof.claim) as readonly unknown[]), proof.claim, hash);
  return successfulOriginal(f.raw("claim"), rpc);
}
