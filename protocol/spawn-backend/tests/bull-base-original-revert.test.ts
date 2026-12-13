import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import type { BullBuyerWalletRequest } from "../src/external-work/bull-base-buyer-wallet";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";
import { observeBaseBullOriginalRevert, type BaseBullOriginalWalletEntry } from "../src/external-work/bull-base-original-revert";

const payer = new Wallet("0x" + "42".repeat(32));
const other = new Wallet("0x" + "63".repeat(32));
const token = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const blockHash = "0x" + "ab".repeat(32), finalHash = "0x" + "cd".repeat(32);
const quantity = (n: number | bigint) => "0x" + n.toString(16);
const word = (n: number) => "0x" + n.toString(16).padStart(64, "0");

async function fixture(step: "approve" | "fund" = "approve") {
  // Unreachable nonce; no real provider, signing session or broadcast.
  const tx = Transaction.from({ type: 2, chainId: 8453, nonce: 9007199254740000,
    to: token, value: 0, data: "0x095ea7b3" + "00".repeat(64), gasLimit: 50000,
    maxFeePerGas: 5, maxPriorityFeePerGas: 1, accessList: [] });
  const signed = Transaction.from(await payer.signTransaction(tx));
  const body = { order_id: "original-order", order_digest: hash("terms"), step,
    sender: payer.address.toLowerCase(), unsigned_transaction: tx.unsignedSerialized,
    quote_expiry_seconds: 2000000000, additional_fee_bound_wei: "2000", max_gas_cost_wei: "300000" };
  const request: BullBuyerWalletRequest = { ...body, request_id: hash(body) };
  const original: BaseBullOriginalWalletEntry = { request, transaction_hash: signed.hash! };
  const receipt = { transactionHash: signed.hash, blockHash, blockNumber: "0x10", transactionIndex: "0x1",
    from: body.sender, to: token, type: "0x2", status: "0x0", logs: [],
    gasUsed: quantity(30000), effectiveGasPrice: "0x3", l1Fee: "0x64" };
  const mined = { hash: signed.hash, blockHash, blockNumber: "0x10", transactionIndex: "0x1",
    from: body.sender, to: token, input: tx.data, value: "0x0", chainId: "0x2105", type: "0x2",
    nonce: quantity(tx.nonce), gas: quantity(tx.gasLimit), maxFeePerGas: "0x5", maxPriorityFeePerGas: "0x1",
    accessList: [], r: signed.signature!.r, s: signed.signature!.s, v: quantity(signed.signature!.yParity) };
  const block = { hash: blockHash, number: "0x10", baseFeePerGas: "0x2",
    transactions: ["0x" + "dd".repeat(32), signed.hash] };
  const final = { hash: finalHash, number: "0x20" };
  function makeRpc(change?: (method: string, args: readonly unknown[], value: unknown) => unknown) {
    const rpc: BullBaseRpc = async (method, args) => {
      let value: unknown;
      if (method === "eth_chainId") value = "0x2105";
      else if (method === "eth_getTransactionReceipt") { expect(args).toEqual([signed.hash]); value = receipt; }
      else if (method === "eth_getTransactionByHash") { expect(args).toEqual([signed.hash]); value = mined; }
      else if (method === "eth_getBlockByNumber") {
        expect(args[1]).toBe(false);
        if (args[0] === "finalized" || args[0] === "0x20") value = final;
        else if (args[0] === "0x10") value = block;
        else throw Error("unexpected block");
      } else if (method === "eth_call") {
        expect(args).toEqual([{ to: "0x420000000000000000000000000000000000000f",
          data: "0x275aedd2" + word(30000).slice(2) }, { blockHash, requireCanonical: true }]);
        value = word(25);
      } else throw Error("unexpected or non-read-only RPC: " + method);
      return change ? change(method, args, value) : value;
    };
    return vi.fn(rpc);
  }
  const run = (a = makeRpc(), b = makeRpc()) => observeBaseBullOriginalRevert(original,
    [{ id: "node-a", rpc: a }, { id: "node-b", rpc: b }]);
  return { original, receipt, mined, block, final, makeRpc, run, tx, signed };
}

describe("positive original Base revert evidence", () => {
  it.each(["approve", "fund"] as const)("matches signed %s bytes, canonical finality and fees on two nodes", async step => {
    const f = await fixture(step), a = f.makeRpc(), b = f.makeRpc();
    const result = await f.run(a, b);
    expect(result).toMatchObject({
      scope: "exact_transaction_call_reverted", chain_id: 8453, order_id: "original-order",
      request_id: f.original.request.request_id, transaction_hash: f.signed.hash, nonce: f.tx.nonce,
      source_ids: ["node-a", "node-b"], block_hash: blockHash, block_number: "16", transaction_index: "1",
      execution_fee_wei: "90000", l1_fee_wei: "100", operator_fee_observed_wei: "25",
      observed_fee_total_wei: "90125", receipt_fee_lower_bound_wei: "90100",
      fee_observation: "receipt_and_historical_oracle", reserved_fee_bound_wei: "252000",
      observed_fee_bound_exceeded: false, nonce_consumed: true, reservation_disposition: "retain", replacement_authorized: false,
    });
    const { evidence_digest, ...body } = result!;
    expect(evidence_digest).toBe(hash(body));
    expect(await f.run()).toEqual(result);
    expect(JSON.stringify(result)).not.toContain(f.signed.serialized);
    expect(a.mock.calls.map(call => call[0])).toEqual(b.mock.calls.map(call => call[0]));
  });

  it("requires distinct trusted sources before any RPC", async () => {
    const f = await fixture(), a = f.makeRpc(), b = f.makeRpc();
    await expect(observeBaseBullOriginalRevert(f.original, [{ id: "a", rpc: a }, { id: "a", rpc: b }]))
      .rejects.toThrow("BULL_INDEPENDENT_REVERT_SOURCES_REQUIRED");
    await expect(observeBaseBullOriginalRevert(f.original, [{ id: "a", rpc: a }, { id: "b", rpc: a }]))
      .rejects.toThrow("BULL_INDEPENDENT_REVERT_SOURCES_REQUIRED");
    expect(a).not.toHaveBeenCalled(); expect(b).not.toHaveBeenCalled();
  });

  it("rejects absent or altered journal pins before RPC", async () => {
    const f = await fixture(), a = f.makeRpc(), b = f.makeRpc();
    const nodes = [{ id: "a", rpc: a }, { id: "b", rpc: b }] as const;
    await expect(observeBaseBullOriginalRevert({ ...f.original, transaction_hash: null }, nodes))
      .rejects.toThrow("BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    await expect(observeBaseBullOriginalRevert({ ...f.original, request: { ...f.original.request, additional_fee_bound_wei: "0" } }, nodes))
      .rejects.toThrow("BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    expect(a).not.toHaveBeenCalled(); expect(b).not.toHaveBeenCalled();
  });

  it.each(["missing", "success", "not-final", "fork", "wrong-chain", "rpc-failure"] as const)
    ("holds %s evidence instead of treating absence or nonce count as no effect", async mode => {
      const f = await fixture();
      const bad = f.makeRpc((method, args, value) => {
        if (mode === "missing" && method === "eth_getTransactionReceipt") return null;
        if (mode === "success" && method === "eth_getTransactionReceipt") return { ...f.receipt, status: "0x1" };
        if (mode === "not-final" && method === "eth_getBlockByNumber" && args[0] === "finalized") return { ...f.final, number: "0xf" };
        if (mode === "fork" && method === "eth_getBlockByNumber" && args[0] === "0x10") return { ...f.block, hash: finalHash };
        if (mode === "wrong-chain" && method === "eth_chainId") return "0x1";
        if (mode === "rpc-failure") throw Error("unavailable");
        return value;
      });
      await expect(f.run(f.makeRpc(), bad)).resolves.toBeNull();
    });

  it("rejects forged signature, changed nonce/calldata or access list", async () => {
    const f = await fixture(), foreign = Transaction.from(await other.signTransaction(f.tx));
    for (const altered of [{ r: foreign.signature!.r, s: foreign.signature!.s, v: quantity(foreign.signature!.yParity) },
      { nonce: quantity(f.tx.nonce + 1) }, { input: "0xdeadbeef" }, { accessList: [{ address: token, storageKeys: [] }] },
      { from: other.address }, { transactionIndex: "0x0" }, { yParity: "0x2" }]) {
      const bad = f.makeRpc((method, _args, value) => method === "eth_getTransactionByHash" ? { ...f.mined, ...altered } : value);
      await expect(f.run(f.makeRpc(), bad)).resolves.toBeNull();
    }
  });

  it("rejects incorrect receipt placement, logs or execution fee", async () => {
    const f = await fixture();
    for (const altered of [{ transactionIndex: "0x0" }, { logs: [{ address: token }] }, { gasUsed: quantity(50001) },
      { effectiveGasPrice: "0x4" }, { transactionHash: finalHash }, { type: "0x4" }]) {
      const bad = f.makeRpc((method, _args, value) => method === "eth_getTransactionReceipt" ? { ...f.receipt, ...altered } : value);
      await expect(f.run(f.makeRpc(), bad)).resolves.toBeNull();
    }
  });

  it("rejects changed canonical blocks and conflicting fee observations", async () => {
    const f = await fixture();
    let reads = 0;
    const stale = f.makeRpc((method, args, value) => method === "eth_getBlockByNumber" && args[0] === "0x10" && ++reads === 2 ?
      { ...f.block, hash: finalHash } : value);
    await expect(f.run(f.makeRpc(), stale)).resolves.toBeNull();
    const disagreement = f.makeRpc((method, _args, value) => method === "eth_call" ? word(26) : value);
    await expect(f.run(f.makeRpc(), disagreement)).resolves.toBeNull();
  });

  it("retains missing L1/operator fee as unknown and preserves all holds", async () => {
    const f = await fixture();
    const missing = () => f.makeRpc((method, _args, value) => {
      if (method === "eth_call") throw Error("archive unavailable");
      if (method === "eth_getTransactionReceipt") return { ...f.receipt, l1Fee: undefined };
      return value;
    });
    await expect(f.run(missing(), missing())).resolves.toMatchObject({
      receipt_fee_lower_bound_wei: "90000", observed_fee_total_wei: null, l1_fee_wei: null,
      operator_fee_observed_wei: null, fee_observation: "incomplete", reservation_disposition: "retain",
      replacement_authorized: false,
    });
  });

  it("reports an observed additional fee overrun even when total reservation covers it", async () => {
    const f = await fixture(), expensive = () => f.makeRpc((method, _args, value) => method === "eth_call" ? word(5000) : value);
    await expect(f.run(expensive(), expensive())).resolves.toMatchObject({
      observed_fee_total_wei: "95100", observed_fee_bound_exceeded: true, reservation_disposition: "retain", replacement_authorized: false,
    });
  });

  it("rejects accessor-backed and prototype-inherited receipt sources without invoking getters", async () => {
    const f = await fixture();
    const sharedRpc = f.makeRpc();
    const dummyRpc: BullBaseRpc = async () => null;
    let rpcReads = 0;
    const mutatingSource = { id: "node-b" } as { id: string; rpc: BullBaseRpc };
    Object.defineProperty(mutatingSource, "rpc", {
      enumerable: true,
      get() {
        return ++rpcReads === 1 ? dummyRpc : sharedRpc;
      },
    });
    await expect(
      observeBaseBullOriginalRevert(f.original, [{ id: "node-a", rpc: sharedRpc }, mutatingSource]),
    ).rejects.toMatchObject({ code: "BULL_INDEPENDENT_REVERT_SOURCES_REQUIRED", status: 409 });
    expect(rpcReads).toBe(0);

    const inheritedSource = Object.assign(Object.create({ rpc: dummyRpc }), { id: "node-c" }) as { id: string; rpc: BullBaseRpc };
    await expect(
      observeBaseBullOriginalRevert(f.original, [{ id: "node-a", rpc: sharedRpc }, inheritedSource]),
    ).rejects.toMatchObject({ code: "BULL_INDEPENDENT_REVERT_SOURCES_REQUIRED", status: 409 });
  });
});
