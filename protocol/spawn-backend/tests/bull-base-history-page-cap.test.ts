import { describe, expect, it } from "vitest";
import {
  observeBaseBullExclusiveCreditHistory,
  observeBaseBullSettlement,
  type BullBaseRpc,
} from "../src/external-work/bull-base-funding";
import { bullHireChains } from "../src/external-work/bull-hire";

const address = (byte: string) => "0x" + byte.repeat(20);
const digest = (byte: string) => "0x" + byte.repeat(32);
const word = (v: string | number) => BigInt(v).toString(16).padStart(64, "0");
const encode = (...ws: (string | number)[]) => "0x" + ws.map(word).join("");
const hex = (n: number) => "0x" + n.toString(16);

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
const creditBlockHash = digest("bb");
const claimBlockHash = digest("cc");
const finalizedHash = digest("dd");
const deployed = 64_410_952;

// Exclusive-history fixture: refund credit at deployed+2050, then
// claimLogCount Claimed logs for the same asset in the next block, all
// returned as one eth_getLogs page. The history is ambiguous either way,
// so the documented outcome is a hold (null).
function historyFixture(claimLogCount: number) {
  const first = deployed + 2050;
  const finalized = {
    number: hex(first + 100),
    hash: finalizedHash,
    // Refund credit settles after expiry; keep fixture chronology valid.
    timestamp: hex(terms.expires_at_seconds + 3),
  };
  const creditReceipt = {
    transactionHash: creditTx,
    status: "0x1",
    blockHash: creditBlockHash,
    blockNumber: hex(first),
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
  const ownCredit = {
    address: terms.contract,
    transactionHash: creditTx,
    blockHash: creditBlockHash,
    blockNumber: hex(first),
    transactionIndex: "0x0",
    topics: [owedTopic, encode(terms.token), encode(terms.payer)],
    data: encode(terms.amount_micro),
  };
  const claimLogs = Array.from({ length: claimLogCount }, (_, i) => ({
    address: terms.contract,
    transactionHash: digest("ee"),
    blockHash: claimBlockHash,
    blockNumber: hex(first + 1),
    transactionIndex: hex(i),
    topics: [claimedTopic, encode(terms.token), encode(terms.payer)],
    data: encode(terms.amount_micro),
  }));
  const rpc: BullBaseRpc = async (method, params) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_getTransactionReceipt") return creditReceipt;
    if (method === "eth_getBlockByNumber") {
      if (params[0] === "finalized") return finalized;
      const n = Number(BigInt(params[0] as string));
      return {
        number: hex(n),
        hash: n === first ? creditBlockHash : finalizedHash,
        timestamp: hex(terms.expires_at_seconds + 1),
        transactions: [creditTx],
      };
    }
    if (method === "eth_call") {
      const call = params[0] as { data: string };
      if (call.data === "0xd5a7420d" + word(6)) return agreement;
      if (call.data === "0x3c5da3e1" + word(6)) return conditions;
    }
    if (method === "eth_getLogs") {
      const f = params[0] as {
        topics: string[];
        fromBlock: string;
        toBlock: string;
      };
      const inRange = (b: number) =>
        b >= Number(BigInt(f.fromBlock)) && b <= Number(BigInt(f.toBlock));
      if (f.topics[0] === owedTopic) return inRange(first) ? [ownCredit] : [];
      return claimLogs.filter(() => inRange(first + 1));
    }
    throw new Error("unmocked " + method);
  };
  return { rpc };
}

async function observe(claimLogCount: number) {
  const { rpc } = historyFixture(claimLogCount);
  const credit = await observeBaseBullSettlement(
    terms,
    "6",
    "refund",
    creditTx,
    rpc,
  );
  if (credit?.type !== "credit") throw new Error("expected credit");
  return observeBaseBullExclusiveCreditHistory(terms, credit, rpc);
}

describe("exclusive credit history page over the log cap", () => {
  it("holds with null at exactly 2048 claim logs in one page", async () => {
    await expect(observe(2048)).resolves.toBeNull();
  });

  it("holds with null, not an evidence mismatch, at 2049 claim logs in one page", async () => {
    await expect(observe(2049)).resolves.toBeNull();
  });
});
