import { expect } from "vitest";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";
import type {
  BullOrder,
  BullSettlementKind,
} from "../src/external-work/bull-funded-order";

// Contract logs and calldata from the verified Base BullAgreement v5 ABI.
const topics = {
  transfer:
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  release: "0x3bfce8de0db7450cc169b94323c210e69a36c6a4a58c9f5d96bec4973adce392",
  refund: "0x7ca5472b7ea78c2c0141c5a12ee6d170cf4ce8ed06be3d22c8252ddfc7a6a2c4",
  owed: "0x7db67ca0eaf1eb1df6356349ae960f6d765d6ac9107e8ba57035a12bab0d5290",
  claimed: "0xf7a40077ff7a04c7e61f6f26fb13774259ddf1b6bce9ecf26a8276cdd3992683",
};
const word = (v: string | number) => BigInt(v).toString(16).padStart(64, "0");
const encode = (...v: (number | string)[]) => "0x" + v.map(word).join("");

export function deferredPayment(
  order: BullOrder,
  kind: BullSettlementKind,
  destination: string,
  blockOffset = 0,
) {
  const { terms, lock, settlement_intent: intent } = order;
  const block = (number: number) => "0x" + (blockOffset + number).toString(16);
  const creditHeight = block(0x20), claimHeight = block(0x24), finalizedHeight = block(0x25);
  const owner = kind === "release" ? terms.payee : terms.payer;
  // Settlement chronology: release at or before expiry, refund after it.
  const creditTime = kind === "release"
    ? terms.expires_at_seconds - 16
    : terms.expires_at_seconds + 1;
  const time = (offset: number) => "0x" + (creditTime + offset).toString(16);
  const amount = encode(terms.amount_micro);
  const id = lock!.agreement_id;
  const original = intent!.transaction_hash,
    claim = "0x" + "f".repeat(64);
  const originalBlock = "0x" + "b".repeat(64),
    claimBlock = "0x" + "c".repeat(64);
  function event(
    hash: string,
    block: string,
    number: string,
    address: string,
    topics: string[],
  ) {
    return {
      transactionHash: hash,
      blockHash: block,
      blockNumber: number,
      transactionIndex: "0x0",
      address,
      topics,
      data: amount,
      removed: false,
    };
  }
  const credit = event(original, originalBlock, creditHeight, terms.contract, [
    topics.owed,
    encode(terms.token),
    encode(owner),
  ]);
  const settled = event(original, originalBlock, creditHeight, terms.contract, [
    topics[kind],
    encode(id),
    encode(owner),
  ]);
  const claimed = event(claim, claimBlock, claimHeight, terms.contract, [
    topics.claimed,
    encode(terms.token),
    encode(destination),
  ]);
  const paid = event(claim, claimBlock, claimHeight, terms.token, [
    topics.transfer,
    encode(terms.contract),
    encode(destination),
  ]);
  const history = [claimed];
  const raw = {
    hash: claim,
    blockHash: claimBlock,
    from: owner,
    to: terms.contract,
    value: "0x0",
    input:
      destination === owner
        ? "0x1e83409a" + word(terms.token)
        : "0x34a1ca89" + word(terms.token) + word(destination),
  };
  const rpc: BullBaseRpc = async (method, params) => {
    switch (method) {
      case "eth_chainId":
        return "0x2105";
      case "eth_getTransactionReceipt": {
        if (params[0] !== original && params[0] !== claim) return null;
        const isClaim = params[0] === claim;
        return {
          transactionHash: params[0],
          blockHash: isClaim ? claimBlock : originalBlock,
          blockNumber: isClaim ? claimHeight : creditHeight,
          transactionIndex: "0x0",
          status: "0x1",
          from: isClaim ? owner : terms.arbiter,
          to: terms.contract,
          logs: isClaim ? [paid, claimed] : [credit, settled],
        };
      }
      case "eth_getBlockByNumber": {
        expect(params[1]).toBe(false);
        if (params[0] === "finalized" || params[0] === finalizedHeight)
          return {
            number: finalizedHeight,
            hash: "0x" + "d".repeat(64),
            timestamp: time(16),
          };
        if (params[0] === creditHeight)
          return {
            number: creditHeight,
            hash: originalBlock,
            timestamp: time(0),
            transactions: [original],
          };
        if (params[0] === claimHeight)
          return {
            number: claimHeight,
            hash: claimBlock,
            timestamp: time(9),
            transactions: [claim],
          };
        break;
      }
      case "eth_call": {
        expect(params[1]).toEqual({
          blockHash: "0x" + "d".repeat(64),
          requireCanonical: true,
        });
        const data = (params[0] as { data: string }).data;
        if (data === "0xd5a7420d" + word(id))
          return encode(
            terms.payer,
            terms.payee,
            terms.token,
            terms.amount_micro,
            terms.expires_at_seconds,
            kind === "release" ? 2 : 3,
            terms.terms_hash,
          );
        if (data === "0x3c5da3e1" + word(id))
          return encode(32, 1, 32, 1, terms.arbiter, 128, 0, 0);
        if (kind === "release" && data === "0x1845a4af" + word(id) + word(0))
          return encode(1);
        break;
      }
      case "eth_getTransactionByHash":
        expect(params).toEqual([claim]);
        return raw;
      case "eth_getLogs": {
        const range = params[0] as {address: string; topics: string[]; fromBlock: string; toBlock: string};
        expect(range.address).toBe(terms.contract);
        const credits = range.topics[0] === topics.owed;
        expect(range.topics).toEqual(credits ? credit.topics : [topics.claimed, encode(terms.token)]);
        return (credits ? [credit] : history).filter(log => BigInt(log.blockNumber) >= BigInt(range.fromBlock)
          && BigInt(log.blockNumber) <= BigInt(range.toBlock));
      }
    }
    throw new Error("Unexpected chain read " + method);
  };
  return { rpc, claim, raw, paid, claimed, history };
}
