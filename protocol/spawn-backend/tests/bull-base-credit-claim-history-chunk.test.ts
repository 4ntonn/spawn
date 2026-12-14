import { describe, expect, it } from "vitest";
import {
  observeBaseBullSettlement,
  verifyBaseBullCreditClaim,
  type BullBaseRpc,
} from "../src/external-work/bull-base-funding";
import { bullHireChains } from "../src/external-work/bull-hire";

const address = (byte: string) => "0x" + byte.repeat(20);
const digest = (byte: string) => "0x" + byte.repeat(32);
const word = (v: string | number) => BigInt(v).toString(16).padStart(64, "0");
const encode = (...ws: (string | number)[]) => "0x" + ws.map(word).join("");
const hex = (n: number) => "0x" + n.toString(16);

const transferTopic =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const refundTopic =
  "0x7ca5472b7ea78c2c0141c5a12ee6d170cf4ce8ed06be3d22c8252ddfc7a6a2c4";
const owedTopic =
  "0x7db67ca0eaf1eb1df6356349ae960f6d765d6ac9107e8ba57035a12bab0d5290";
const claimedTopic =
  "0xf7a40077ff7a04c7e61f6f26fb13774259ddf1b6bce9ecf26a8276cdd3992683";

const terms = {
  chain: "base" as const,
  contract: bullHireChains.base.agreement,
  token: bullHireChains.base.token,
  payer: address("11"),
  payee: address("22"),
  arbiter: address("33"),
  amount_micro: "4000001",
  terms_hash: digest("44"),
  expires_at_seconds: 4102444800,
};
const creditTx = digest("aa");
const claimTx = digest("ee");
const creditBlockHash = digest("bb");
const claimBlockHash = digest("cc");
const finalizedHash = digest("dd");

// Refund credit at creditBlock, beneficiary (payer) claims at claimBlock.
// Provider-style RPC: eth_getLogs ranges over 10,000 blocks are rejected,
// as common hosted Base RPCs do, and logs are filtered to the range.
function claimFixture(creditBlock: number, claimBlock: number) {
  const finalized = {
    number: hex(claimBlock + 10),
    hash: finalizedHash,
    // Refund credit settles after expiry; keep fixture chronology valid.
    timestamp: hex(terms.expires_at_seconds + 3),
  };
  const creditReceipt = {
    transactionHash: creditTx,
    status: "0x1",
    blockHash: creditBlockHash,
    blockNumber: hex(creditBlock),
    transactionIndex: "0x0",
    from: address("55"),
    to: terms.contract,
    logs: [
      {
        address: terms.contract,
        transactionHash: creditTx,
        blockHash: creditBlockHash,
        removed: false,
        topics: [owedTopic, encode(terms.token), encode(terms.payer)],
        data: encode(terms.amount_micro),
      },
      {
        address: terms.contract,
        transactionHash: creditTx,
        blockHash: creditBlockHash,
        removed: false,
        topics: [refundTopic, encode(6), encode(terms.payer)],
        data: encode(terms.amount_micro),
      },
    ],
  };
  const claimReceipt = {
    transactionHash: claimTx,
    status: "0x1",
    blockHash: claimBlockHash,
    blockNumber: hex(claimBlock),
    transactionIndex: "0x0",
    from: terms.payer,
    to: terms.contract,
    logs: [
      {
        address: terms.contract,
        transactionHash: claimTx,
        blockHash: claimBlockHash,
        removed: false,
        topics: [claimedTopic, encode(terms.token), encode(terms.payer)],
        data: encode(terms.amount_micro),
      },
      {
        address: terms.token,
        transactionHash: claimTx,
        blockHash: claimBlockHash,
        removed: false,
        topics: [transferTopic, encode(terms.contract), encode(terms.payer)],
        data: encode(terms.amount_micro),
      },
    ],
  };
  const agreement = encode(
    terms.payer,
    terms.payee,
    terms.token,
    terms.amount_micro,
    terms.expires_at_seconds,
    3,
    terms.terms_hash,
  );
  const conditions = encode(32, 1, 32, 1, terms.arbiter, 128, 0, 0);
  const logRanges: number[] = [];
  const rpc: BullBaseRpc = async (method, params) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_getTransactionReceipt")
      return params[0] === claimTx ? claimReceipt : creditReceipt;
    if (method === "eth_getBlockByNumber") {
      if (params[0] === "finalized") return finalized;
      if (params[0] === hex(creditBlock))
        return {
          number: hex(creditBlock),
          hash: creditBlockHash,
          timestamp: hex(terms.expires_at_seconds + 1),
          transactions: [creditTx],
        };
      if (params[0] === hex(claimBlock))
        return {
          number: hex(claimBlock),
          hash: claimBlockHash,
          timestamp: hex(terms.expires_at_seconds + 2),
          transactions: [claimTx],
        };
    }
    if (method === "eth_call") {
      const call = params[0] as { data: string };
      if (call.data === "0xd5a7420d" + word(6)) return agreement;
      if (call.data === "0x3c5da3e1" + word(6)) return conditions;
    }
    if (method === "eth_getTransactionByHash")
      return {
        hash: claimTx,
        blockHash: claimBlockHash,
        from: terms.payer,
        to: terms.contract,
        input: "0x1e83409a" + word(terms.token),
        value: "0x0",
      };
    if (method === "eth_getLogs") {
      const f = params[0] as { fromBlock: string; toBlock: string };
      const from = Number(BigInt(f.fromBlock));
      const to = Number(BigInt(f.toBlock));
      logRanges.push(to - from + 1);
      if (to - from + 1 > 10_000)
        throw new Error(
          `eth_getLogs range ${to - from + 1} exceeds provider limit 10000`,
        );
      if (claimBlock < from || claimBlock > to) return [];
      return [
        {
          address: terms.contract,
          transactionHash: claimTx,
          blockHash: claimBlockHash,
          blockNumber: hex(claimBlock),
          transactionIndex: "0x0",
          topics: [claimedTopic, encode(terms.token), encode(terms.payer)],
          data: encode(terms.amount_micro),
        },
      ];
    }
    throw new Error("unmocked " + method);
  };
  return { rpc, logRanges };
}

describe("non-exclusive credit claim history scan", () => {
  it("confirms a claim shortly after the credit", async () => {
    const { rpc } = claimFixture(1000, 2000);
    const credit = await observeBaseBullSettlement(
      terms,
      "6",
      "refund",
      creditTx,
      rpc,
    );
    if (credit?.type !== "credit") throw new Error("expected credit");
    const receipt = await verifyBaseBullCreditClaim(
      terms,
      credit,
      claimTx,
      terms.payer,
      rpc,
    );
    expect(receipt?.transaction_hash).toBe(claimTx);
  });

  it("confirms the same valid claim far after the credit without an unbounded eth_getLogs range", async () => {
    const { rpc, logRanges } = claimFixture(1000, 50_000);
    const credit = await observeBaseBullSettlement(
      terms,
      "6",
      "refund",
      creditTx,
      rpc,
    );
    if (credit?.type !== "credit") throw new Error("expected credit");
    const receipt = await verifyBaseBullCreditClaim(
      terms,
      credit,
      claimTx,
      terms.payer,
      rpc,
    );
    expect(receipt?.transaction_hash).toBe(claimTx);
    expect(Math.max(...logRanges)).toBeLessThanOrEqual(2048);
  });
});
