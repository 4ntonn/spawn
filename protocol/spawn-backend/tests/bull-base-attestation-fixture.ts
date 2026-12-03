import { Interface } from "ethers/abi";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { expect, vi } from "vitest";
import { hash } from "../src/common";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";
import type { BullOrder } from "../src/external-work/bull-funded-order";
import type { BullBuyerStep } from "../src/external-work/bull-base-signed";
import { terms as exampleTerms } from "./bull-base-signed-fixtures";

const abi = new Interface([
  "function approve(address,uint256)",
  "event Transfer(address indexed from,address indexed to,uint256 amount)",
  "event Attested(uint256 indexed id,uint256 index,address indexed by)",
]);
const hex = (n: number) => "0x" + n.toString(16);
const digest = (byte: string) => "0x" + byte.repeat(32);
const words = (...vs: (string | number)[]) =>
  "0x" + vs.map((v) => BigInt(v).toString(16).padStart(64, "0")).join("");
export const attestationGas = {
  nonce: 1,
  gas_limit: "80000",
  max_fee_per_gas_wei: "1",
  max_priority_fee_per_gas_wei: "0",
};

export function attestationFixture(funding = digest("aa")) {
  const arbiter = new Wallet("0x" + "ab".repeat(32));
  const terms = { ...exampleTerms, arbiter: arbiter.address.toLowerCase() };
  const now = terms.expires_at_seconds - 200;
  vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  const block = (n: number, transactions: string[] = []) => ({
    number: hex(n),
    hash: digest(n.toString(16).padStart(2, "0")),
    timestamp: hex(now - 12 + n),
    transactions,
  });
  const pinned = digest("bb"),
    other = digest("cc");
  const funded = block(10, [funding]),
    reviewed = block(12),
    parent = block(14);
  const mined = block(15, [other, pinned]);
  const delivery = { revision: 1, artifact_hash: hash("artifact"), receipt_id: "delivery-1" };
  const approval = (role: "buyer" | "seller") => ({
    role,
    owner_id: role,
    installation_id: role,
    receipt_id: role,
    order_digest: hash(terms),
    wallet: role === "buyer" ? terms.payer : terms.payee,
  });
  const order: BullOrder = {
    terms,
    order_digest: hash(terms),
    approvals: { buyer: approval("buyer"), seller: approval("seller") },
    job_id: terms.order_id,
    funding_tx: funding,
    lock: { agreement_id: "7", transaction_hash: funding, block_hash: funded.hash, block_number: 10 },
    status: "reviewed",
    delivery,
    review: {
      delivery,
      order_digest: hash(terms),
      arbiter: terms.arbiter,
      decision: "accept",
      receipt_id: "review-1",
      owner_id: "reviewer",
    },
    review_checkpoint: {
      review_receipt_id: "review-1",
      recorded_at_ms: now * 1000,
      block_number: 12,
      block_hash: reviewed.hash,
    },
    settlement_intent: null,
    terminal: null,
    deferred_credit: null,
    settlement_check: null,
  };
  const journal = {
    read: (id: string, step: BullBuyerStep) => {
      expect(id).toBe(terms.order_id);
      const approve = step === "approve";
      const unsigned = Transaction.from({
        type: 2,
        chainId: 8453,
        nonce: approve ? 2 : 3,
        gasLimit: 80000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 0n,
        accessList: [],
        value: 0n,
        to: approve ? terms.token : terms.contract,
        data: approve ? abi.encodeFunctionData("approve", [terms.contract, terms.amount_micro]) : "0x",
      });
      const body = {
        order_id: id,
        order_digest: hash(terms),
        step,
        sender: terms.payer,
        unsigned_transaction: unsigned.unsignedSerialized,
        quote_expiry_seconds: terms.expires_at_seconds,
        additional_fee_bound_wei: "100",
        max_gas_cost_wei: terms.max_gas_cost_wei,
      };
      return {
        request: { ...body, request_id: hash(body) },
        transaction_hash: approve ? digest("ad") : funding,
      };
    },
  };
  const meta = { transactionHash: funding, blockHash: funded.hash };
  const fundingReceipt = {
    ...meta,
    from: terms.payer,
    to: terms.contract,
    status: "0x1",
    transactionIndex: "0x0",
    blockNumber: funded.number,
    logs: [
      {
        ...meta,
        address: terms.contract,
        topics: [
          "0x2fb6abb752f03c515bec9dcf9ac7f931bb63cdf1d23d2b1db65811034e38c7d0",
          words(7),
          words(terms.payer),
          words(terms.payee),
        ],
        data: words(terms.token, terms.amount_micro, terms.expires_at_seconds, terms.terms_hash),
      },
      {
        ...meta,
        address: terms.token,
        ...abi.encodeEventLog("Transfer", [terms.payer, terms.contract, terms.amount_micro]),
      },
    ],
  };
  const event = {
    ...abi.encodeEventLog("Attested", [7, 0, terms.arbiter]),
    address: terms.contract,
    transactionIndex: "0x1",
    transactionHash: pinned,
    blockHash: mined.hash,
    blockNumber: mined.number,
  };
  const tx = {
    from: terms.arbiter,
    to: terms.contract,
    blockHash: mined.hash,
    blockNumber: mined.number,
    transactionIndex: "0x1",
    hash: pinned,
    value: "0x0",
    chainId: "0x2105",
    type: "0x2",
    nonce: hex(attestationGas.nonce),
    gas: hex(Number(attestationGas.gas_limit)),
    maxFeePerGas: hex(Number(attestationGas.max_fee_per_gas_wei)),
    maxPriorityFeePerGas: hex(Number(attestationGas.max_priority_fee_per_gas_wei)),
    accessList: [] as { address: string; storageKeys: string[] }[],
    input: "0xa3bb24cc" + words(7, 0).slice(2),
  };
  const state = { finalized: reviewed, priorAttested: false, history: [event] };
  const mine = (hash: string) => {
    tx.hash = hash;
    event.transactionHash = hash;
    mined.transactions[1] = hash;
    state.finalized = mined;
  };
  const rpc: BullBaseRpc = async (method, args) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_getTransactionReceipt") {
      if (args[0] === funding) return fundingReceipt;
      if (args[0] === tx.hash) return { ...tx, status: "0x1", transactionHash: tx.hash, logs: [event] };
      return null;
    }
    if (method === "eth_getBlockByNumber") {
      if (args[0] === "finalized") return state.finalized;
      if (args[0] === "latest") return reviewed;
      return [funded, reviewed, parent, mined].find((b) => args[0] === b.number);
    }
    if (method === "eth_getTransactionByHash" && args[0] === tx.hash) return tx;
    if (method === "eth_getLogs") {
      expect(args[0]).toEqual({ blockHash: mined.hash, address: terms.contract, topics: event.topics });
      return state.history;
    }
    if (method === "eth_call") {
      const call = args[0] as { to: string; data: string };
      const at = args[1] as { blockHash: string; requireCanonical: boolean };
      expect(call.to).toBe(terms.contract);
      expect(at.requireCanonical).toBe(true);
      if (call.data === "0x1845a4af" + words(7, 0).slice(2))
        return words(Number(at.blockHash === parent.hash && state.priorAttested));
      expect(at.blockHash).toBe(reviewed.hash);
      if (call.data === "0xd5a7420d" + words(7).slice(2))
        return words(
          terms.payer,
          terms.payee,
          terms.token,
          terms.amount_micro,
          terms.expires_at_seconds,
          1,
          terms.terms_hash,
        );
      if (call.data === "0x3c5da3e1" + words(7).slice(2))
        return words(32, 1, 32, 1, terms.arbiter, 128, 0, 0);
    }
    throw Error("Unexpected RPC method " + method);
  };
  return { order, terms, arbiter, journal, event, tx, state, rpc, mine, mined, reviewed, pinned, other, now };
}
