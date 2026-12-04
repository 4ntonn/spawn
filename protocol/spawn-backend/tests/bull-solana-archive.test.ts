import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import {
  listBullSolanaHistoryPage, readBullSolanaHistoricalPair,
  type BullSolanaArchiveRpc,
} from "../src/external-work/bull-solana-archive";
import { bullHireChains } from "../src/external-work/bull-hire";

const key = (n: number) => bs58.encode(new Uint8Array(32).fill(n));
const sig = (n: number) => bs58.encode(new Uint8Array(64).fill(n));
const program = bullHireChains.solana.agreement;
const account = key(3);
const original = sig(1), candidate = sig(2);
const pins = { agreement_account: account, original_signature: original, candidate_signature: candidate };
function tx(signature: string, slot: number, v0 = false) {
  return {
    slot, version: v0 ? 0 : "legacy",
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: v0 ? [key(1), program] : [key(1), account, program],
        recentBlockhash: key(10),
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        instructions: [{ programIdIndex: v0 ? 1 : 2, accounts: [0, v0 ? 2 : 1], data: "3" }],
        ...(v0 ? { addressTableLookups: [{ accountKey: key(7), writableIndexes: [1], readonlyIndexes: [] }] } : {}),
      },
    },
    meta: { err: null, loadedAddresses: { writable: v0 ? [account] : [], readonly: [] } },
  };
}
function fixture(sameSlot = false) {
  const originalTx = tx(original, 100);
  const candidateTx = tx(candidate, sameSlot ? 100 : 110, true);
  const blocks: Partial<Record<number, { blockhash: string; signatures: string[] }>> = {
    100: { blockhash: key(11), signatures: sameSlot ? [original, candidate] : [original] },
    ...(sameSlot ? {} : { 110: { blockhash: key(12), signatures: [candidate] } }),
  };
  const requests: [string, readonly unknown[]][] = [];
  const rpc: BullSolanaArchiveRpc = async (method, params) => {
    requests.push([method, params]);
    if (method === "getGenesisHash") return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    if (method === "getSlot") return 120;
    if (method === "getTransaction") {
      expect(params[1]).toEqual({ commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 0 });
      return structuredClone(params[0] === original ? originalTx : candidateTx);
    }
    if (method === "getBlock") {
      expect(params[1]).toEqual({ commitment: "finalized", transactionDetails: "signatures", rewards: false });
      return structuredClone(blocks[Number(params[0])] ?? null);
    }
    if (method === "getSignaturesForAddress") return [
      { signature: candidate, slot: 110, err: null, confirmationStatus: "finalized" },
      { signature: original, slot: 100, err: null, confirmationStatus: "finalized" },
    ];
    throw Error("Unexpected method " + method);
  };
  return { rpc, requests, originalTx, candidateTx, blocks };
}
describe("Bull Solana archive provenance (synthetic RPC, not payment evidence)", () => {
  it.each([false, true])("recovers a retained candidate after restart, same slot=%s", async same => {
    const a = fixture(same), b = fixture(same);
    const seen = await readBullSolanaHistoricalPair(pins, a.rpc);
    expect(seen).toEqual(await readBullSolanaHistoricalPair(pins, b.rpc));
    expect(seen).toMatchObject({
      kind: "historical_program_invocation_candidate", program, agreement_account: account,
      original: { signature: original, version: "legacy", transaction_index: 0 },
      candidate: { signature: candidate, version: 0, transaction_index: same ? 1 : 0, accounts: [key(1), account] },
      funding_verified: false, settlement_verified: false, authorized_to_spend: false,
    });
    expect(a.requests.every(([m]) => ["getGenesisHash", "getSlot", "getTransaction", "getBlock"].includes(m))).toBe(true);
  });
  it.each(["getTransaction", "getBlock"] as const)("retains unknown on pruned %s", async missing => {
    const { rpc } = fixture();
    expect(await readBullSolanaHistoricalPair(pins, (m,p) => m === missing ? Promise.resolve(null) : rpc(m,p))).toBeNull();
  });
  it("retains unknown when v0 historical lookup metadata is missing", async () => {
    const { rpc } = fixture();
    expect(await readBullSolanaHistoricalPair(pins, async (m,p) => {
      const value = await rpc(m,p);
      if (m === "getTransaction" && p[0] === candidate) delete (value as any).meta.loadedAddresses;
      return value;
    })).toBeNull();
  });
  it.each(["genesis", "wrong signature", "failed", "wrong program", "unrelated account", "readonly", "duplicate account", "wrong version", "wrong lookup length", "out-of-range instruction", "ambiguous", "wrong block membership", "duplicate block membership", "reversed chronology", "block drift"] as const)("refuses %s", async failure => {
    const f = fixture();
    let blockReads = 0;
    const rpc: BullSolanaArchiveRpc = async (m,p) => {
      const v = await f.rpc(m,p);
      if (m === "getGenesisHash" && failure === "genesis") return key(8);
      if (m === "getTransaction" && p[0] === candidate) {
        const t = v as any;
        if (failure === "wrong signature") t.transaction.signatures[0] = sig(9);
        if (failure === "failed") t.meta.err = { InstructionError: [0, "Custom"] };
        if (failure === "wrong program") t.transaction.message.accountKeys[1] = key(9);
        if (failure === "unrelated account") t.meta.loadedAddresses.writable[0] = key(9);
        if (failure === "readonly") {
          t.transaction.message.addressTableLookups[0].writableIndexes = [];
          t.transaction.message.addressTableLookups[0].readonlyIndexes = [1];
          t.meta.loadedAddresses = { writable: [], readonly: [account] };
        }
        if (failure === "duplicate account") t.meta.loadedAddresses.writable[0] = key(1);
        if (failure === "wrong version") t.version = "legacy";
        if (failure === "wrong lookup length") t.meta.loadedAddresses.writable.push(key(8));
        if (failure === "out-of-range instruction") t.transaction.message.instructions[0].accounts.push(200);
        if (failure === "ambiguous") t.transaction.message.instructions.push(t.transaction.message.instructions[0]);
        if (failure === "reversed chronology") t.slot = 90;
      }
      if (m === "getBlock" && p[0] === 90 && failure === "reversed chronology")
        return { blockhash: key(9), signatures: [candidate] };
      if (m === "getBlock" && p[0] === 110) {
        const b = v as any;
        if (failure === "wrong block membership") b.signatures = [sig(9)];
        if (failure === "duplicate block membership") b.signatures.push(candidate);
        if (failure === "block drift" && ++blockReads === 2) b.blockhash = key(9);
      }
      return v;
    };
    await expect(readBullSolanaHistoricalPair(pins, rpc)).rejects.toMatchObject({ code: "BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH" });
  });
  it("returns unknown for a candidate beyond finalized root", async () => {
    const {rpc} = fixture();
    expect(await readBullSolanaHistoricalPair(pins, (m,p) => m === "getSlot" ? Promise.resolve(105) : rpc(m,p))).toBeNull();
  });
  it("normalizes archival outages to retryable unknown", async () => {
    await expect(readBullSolanaHistoricalPair(pins, async () => { throw Error("pruned"); }))
      .rejects.toMatchObject({ code: "BULL_SOLANA_ARCHIVE_UNAVAILABLE", retryable: true });
  });
  it("rejects invalid identities and self-replays before RPC", async () => {
    for (const input of [{ ...pins, candidate_signature: original }, { ...pins, agreement_account: program }, { ...pins, original_signature: key(1) }]) {
      await expect(readBullSolanaHistoricalPair(input, async () => { throw Error("unexpected"); }))
        .rejects.toMatchObject({ code: "BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH" });
    }
  });
  it("returns a bounded candidate page and retains its exact cursor", async () => {
    const f = fixture();
    const page = await listBullSolanaHistoryPage({ agreement_account: account, limit: 2 }, f.rpc);
    expect(page).toMatchObject({ next_before: original, history_complete: false, authorized_to_spend: false,
      candidates: [{ signature: candidate, slot: 110, succeeded: true }, { signature: original, slot: 100, succeeded: true }] });
    const second = await listBullSolanaHistoryPage({ agreement_account: account, before: page.next_before!, limit: 2 }, async (m,p) => {
      if (m === "getSignaturesForAddress") {
        expect(p).toEqual([account, { commitment: "finalized", limit: 2, before: original }]);
        return [];
      }
      return f.rpc(m,p);
    });
    expect(second).toMatchObject({ candidates: [], next_before: null, history_complete: false });
  });
  it.each(["duplicate", "cursor", "nonfinal", "order", "future", "over-limit", "missing error"] as const)("rejects malformed history %s", async failure => {
    const { rpc } = fixture();
    await expect(listBullSolanaHistoryPage({ agreement_account: account, before: sig(9), limit: 2 }, async (m,p) => {
      const value = await rpc(m,p);
      if (m !== "getSignaturesForAddress") return value;
      const rows = value as any[];
      if (failure === "duplicate") rows[1].signature = candidate;
      if (failure === "cursor") rows[1].signature = sig(9);
      if (failure === "nonfinal") rows[0].confirmationStatus = "confirmed";
      if (failure === "order") rows.reverse();
      if (failure === "future") rows[0].slot = 121;
      if (failure === "over-limit") rows.push(rows[1]);
      if (failure === "missing error") delete rows[0].err;
      return rows;
    })).rejects.toMatchObject({ code: "BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH" });
  });
});
