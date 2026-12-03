import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import {
  discoverBaseBullSettlement,
  type BullBaseRpc,
} from "../src/external-work/bull-base-funding";
import {
  BullFundedOrderStore,
  type BullFundedTerms,
} from "../src/external-work/bull-funded-order";
import { TestSql } from "./sql";

interface Sample {
  terms: BullFundedTerms;
  kind: "release" | "refund";
  deferred: boolean;
  checkpoint: { block_number: number; block_hash: string };
  funding_tx: string;
  terminal_tx: string;
  claim_tx?: string;
  destination: string;
  calls: [string, unknown[], unknown][];
}
const samples: Sample[] = JSON.parse(
  readFileSync(
    new URL("./fixtures/bull-permissionless-anvil.json", import.meta.url),
    "utf8",
  ),
);
const replaced = "0x" + "f".repeat(64);
function replay(s: Sample): BullBaseRpc {
  return async (m, p) => {
    const params =
      m === "eth_getBlockByNumber" && p[0] === "latest"
        ? ["0x" + s.checkpoint.block_number.toString(16), false]
        : p;
    const found = s.calls.find(
      ([method, args]) =>
        method === m && JSON.stringify(args) === JSON.stringify(params),
    );
    if (!found)
      throw Error("Unrecorded RPC " + m + " " + JSON.stringify(params));
    return structuredClone(found[2]);
  };
}
describe("canonical settlement by another caller", () => {
  it.each(samples)(
    "recovers third-party $kind including deferred=$deferred in the original SQLite order",
    async (s) => {
      const dir = mkdtempSync(join(tmpdir(), "third-party-bull-"));
      const sql = new TestSql();
      sql.db.close();
      const open = () => {
        sql.db = new DatabaseSync(join(dir, "orders.sqlite"));
        return new BullFundedOrderStore(
          sql,
          (fn) => sql.transaction(fn),
          () => (s.terms.expires_at_seconds - 201) * 1000,
        );
      };
      let store = open();
      try {
        const { terms, funding_tx, terminal_tx } = s,
          id = terms.order_id,
          rpc = replay(s);
        const role = (r: "buyer" | "seller") => ({
          role: r,
          owner_id: r + "-owner",
          installation_id: r,
          wallet: r === "buyer" ? terms.payer : terms.payee,
          order_digest: hash(terms),
          receipt_id: r + "-approval",
        });
        store.reserve(terms, { buyer: role("buyer"), seller: role("seller") });
        store.bindFundingTransaction(id, funding_tx);
        const found = await discoverBaseBullSettlement(
          terms,
          funding_tx,
          rpc,
          s.checkpoint,
        );
        expect(found?.caller).not.toBe(terms.arbiter);
        expect(found?.caller).not.toBe(terms.payer);
        expect(found?.caller).not.toBe(terms.payee);
        expect(found?.observed.receipt.transaction_hash).toBe(terminal_tx);
        // The release that defers payment was observed before any work was admitted.
        if (s.kind === "release" && !s.deferred) {
          await store.confirmFunding(id, async () => found!.lock);
          await store.admitWork(
            id,
            async () => found!.lock,
            () => id,
          );
          const d = {
            revision: 1,
            artifact_hash: hash("exact delivered bytes"),
            receipt_id: "delivery-1",
          };
          store.recordDelivery(id, d);
          store.recordReview(id, {
            delivery: d,
            order_digest: hash(terms),
            arbiter: terms.arbiter,
            owner_id: "independent",
            decision: "accept",
            receipt_id: "review-1",
          });
          await store.checkpointBaseReview(id, "review-1", rpc);
          store.planSettlement(id, "release", replaced);
        }
        const first = await Promise.all([
          store.reconcileBaseSettlement(id, rpc),
          store.reconcileBaseSettlement(id, rpc),
        ]);
        expect(first[0]).toEqual(first[1]);
        expect(first[0].observed_settlement?.receipt.transaction_hash).toBe(
          terminal_tx,
        );
        expect(first[0].lock?.transaction_hash).toBe(funding_tx);
        const discrepancy = s.kind === "release" && s.deferred;
        expect(first[0].observed_settlement?.review_chronology).toBe(
          s.kind === "refund" ? "refund" : discrepancy ? "unproven" : "prior",
        );
        if (first[0].settlement_intent)
          expect(first[0].settlement_intent.transaction_hash).toBe(replaced);
        if (s.deferred) {
          expect(first[0].terminal).toBeNull();
          expect(first[0].settlement_check).toBe("credit_unclaimed");
          expect(() => store.planSettlement(id, s.kind, replaced)).toThrow();
          sql.db.close();
          store = open();
          const paid = await store.confirmBaseCreditClaim(
            id,
            s.claim_tx!,
            s.destination,
            rpc,
          );
          expect(paid.terminal?.transaction_hash).toBe(s.claim_tx);
          expect(paid.deferred_credit?.receipt.transaction_hash).toBe(
            terminal_tx,
          );
        }
        sql.db.close();
        store = open();
        const again = await store.reconcileBaseSettlement(id, async () => {
          throw Error("repayment");
        });
        expect(again.status).toBe(
          s.kind === "refund"
            ? "refunded"
            : discrepancy
              ? "released_unreviewed"
              : "released",
        );
        if (discrepancy || s.kind === "refund") expect(again.job_id).toBeNull();
        expect(again.observed_settlement).toEqual(first[0].observed_settlement);
      } finally {
        sql.db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it("withholds ordering for a reorged or late review tip", async () => {
    const s = samples[0],
      rpc = replay(s);
    for (const cp of [
      { ...s.checkpoint, block_hash: replaced },
      { ...s.checkpoint, block_number: s.checkpoint.block_number + 1000 },
      null,
    ]) {
      expect(
        (await discoverBaseBullSettlement(s.terms, s.funding_tx, rpc, cp))
          ?.priorReview,
      ).toBe(false);
    }
  });
  it.each([
    "calldata",
    "asset",
    "agreement",
    "removed",
    "unfinalized",
    "orphan",
  ] as const)("rejects or waits for %s evidence", async (failure) => {
    const s = samples[0],
      original = replay(s);
    const rpc: BullBaseRpc = async (m, p) => {
      const result = (await original(m, p)) as any;
      if (m === "eth_getTransactionByHash" && failure === "calldata")
        result.input = "0x278ecde1" + result.input.slice(10);
      if (
        m === "eth_getTransactionReceipt" &&
        p[0] === s.terminal_tx &&
        failure === "asset"
      )
        result.logs[0].address = s.terms.payee;
      if (m === "eth_getLogs" && failure === "agreement")
        result[0].topics[1] = replaced;
      if (m === "eth_getLogs" && failure === "removed")
        result[0].removed = true;
      if (
        m === "eth_getTransactionReceipt" &&
        p[0] === s.terminal_tx &&
        failure === "unfinalized"
      )
        result.blockNumber = "0xffffff";
      if (
        m === "eth_getTransactionReceipt" &&
        p[0] === s.terminal_tx &&
        failure === "orphan"
      )
        result.blockHash = replaced;
      return result;
    };
    const pending = discoverBaseBullSettlement(
      s.terms,
      s.funding_tx,
      rpc,
      s.checkpoint,
    );
    if (failure === "orphan" || failure === "unfinalized")
      await expect(pending).resolves.toBeNull();
    else await expect(pending).rejects.toThrow();
  });
});
