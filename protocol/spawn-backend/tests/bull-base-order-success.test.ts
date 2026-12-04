import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import type { BullBaseOrderRecovery, BullBaseRecoverySlot } from "../src/external-work/bull-base-order-recovery";
import { observeBaseBullOriginalRevert } from "../src/external-work/bull-base-original-revert";
import { id, permissionlessRefundFixture, revertedOriginal, walletFixture } from "./bull-base-order-recovery-fixture";
import { attestationSuccess, claimSuccess, fundingSuccess, successfulOriginal } from "./bull-base-order-success-fixture";
import { deferredPayment } from "./bull-credit-rpc";
import { quote } from "./bull-base-signed-fixtures";

const legacyGolden = JSON.parse(readFileSync(new URL("./fixtures/bull-original-revert-legacy.json", import.meta.url), "utf8")) as {
  original: unknown; cases: Array<{ name: string; witness: { evidence_digest: string } }>;
};

const fixtures: ReturnType<typeof walletFixture>[] = [];
function setup() {
  vi.spyOn(Date, "now").mockReturnValue((quote.expires_at_seconds - 300) * 1000);
  const f = walletFixture(); fixtures.push(f); return f;
}
afterEach(() => { fixtures.splice(0).forEach(f => f.close()); vi.restoreAllMocks(); });
const selected = (value: BullBaseOrderRecovery, slot: BullBaseRecoverySlot) => value.originals.find(row => row.slot === slot)!;
function originals(f: ReturnType<typeof walletFixture>) {
  return ["bull_funded_orders", "bull_buyer_wallet_requests", "bull_attestation_wallet_requests",
    "bull_settlement_wallet_requests", "bull_credit_wallet_requests", "bull_attestation_fee_coverage", "bull_order_credit_claims"]
    .map(table => [table, [...f.mounted.sql.exec("SELECT * FROM " + table + " ORDER BY order_id")]]);
}
async function positive(slot: BullBaseRecoverySlot) {
  const f = setup();
  let rpc: Awaited<ReturnType<typeof successfulOriginal>>;
  if (slot === "approve") {
    await f.buyerOriginal(slot); rpc = await successfulOriginal(f.raw(slot));
  } else if (slot === "fund") {
    rpc = await fundingSuccess(f);
    expect((await f.mounted.orders.confirmBaseFunding(id, rpc.rpc())).status).toBe("funded");
  } else if (slot === "attest") {
    rpc = await attestationSuccess(f);
    expect((await f.mounted.attest.confirm(id, rpc.rpc()))?.transaction_hash).toBe(f.original(slot).transaction_hash);
  } else if (slot === "settlement") {
    await f.settlementOriginal();
    const order = f.mounted.orders.read(id)!;
    rpc = await successfulOriginal(f.raw(slot), deferredPayment(order, "refund", order.terms.payer).rpc);
    const deferred = await f.mounted.orders.confirmBaseSettlement(id, rpc.rpc());
    expect(deferred.settlement_check).toBe("credit_unclaimed");
    expect(deferred.terminal).toBeNull();
  } else {
    rpc = await claimSuccess(f);
    const claimed = await f.mounted.credit.confirm(id, rpc.rpc());
    expect(claimed.status).toBe("refunded");
    expect(claimed.terminal?.transaction_hash).toBe(f.original(slot).transaction_hash);
  }
  return { f, rpc };
}

describe("successful exact-original receipt fee accounting", () => {
  it.each(legacyGolden.cases)("preserves the independently captured $name legacy witness", async sample => {
    const f = setup(); await f.buyerOriginal("approve");
    expect(f.original("approve")).toEqual(legacyGolden.original);
    const rpc = revertedOriginal(f.raw("approve"));
    const sources = sample.name === "complete_fee" ? rpc.sources() : rpc.sources((method, _args, value) =>
      method === "eth_call" ? undefined : method === "eth_getTransactionReceipt" ? { ...rpc.receipt, l1Fee: undefined } : value);
    const witness = await observeBaseBullOriginalRevert(f.original("approve"), sources);
    expect(witness).toEqual(sample.witness);
    expect(JSON.stringify(witness)).toBe(JSON.stringify(sample.witness));
  });

  it.each(["approve", "fund", "attest", "settlement", "claim"] as const)
    ("retains a real %s journal's successful execution beside its actual business disposition", async slot => {
      const { f, rpc } = await positive(slot);
      const before = originals(f), disposition = f.mounted.recovery.read(id)!.disposition;
      const bound = f.mounted.recovery.read(id)!.known_retained_fee_bound_wei;
      f.expire(); f.revoke();
      const value = await f.mounted.recovery.observe(id, slot, rpc.sources());
      expect(selected(value, slot)).toMatchObject({ state: "finalized_success", nonce_consumed: true,
        transaction_hash: f.original(slot).transaction_hash, execution_fee_wei: "30000",
        receipt_fee_lower_bound_wei: "30100", l1_fee_wei: "100", operator_fee_observed_wei: "25",
        observed_fee_total_wei: "30125", unresolved_fee_components: ["operator_exact_debit"],
        inclusion: { block_hash: rpc.block.hash, block_number: BigInt(rpc.block.number).toString(),
          transaction_index: BigInt(rpc.receipt.transactionIndex).toString() } });
      expect(value).toMatchObject({ known_receipt_fee_lower_bound_wei: "30100", known_retained_fee_bound_wei: bound,
        exact_consumed_total_wei: null, history_complete: false, reservation_disposition: "retain", replacement_authorized: false });
      expect(value.disposition).toEqual(disposition);
      expect(originals(f)).toEqual(before);
      expect(JSON.stringify(value)).not.toContain(f.raw(slot));
      expect(f.mandate.allows).not.toHaveBeenCalled();
      expect(f.mandate.signOnly).not.toHaveBeenCalled();
      expect(f.mandate.submitWithinFeeBound).not.toHaveBeenCalled();
      expect(f.reopen().recovery.read(id)).toEqual(value);
      expect(await f.mounted.recovery.observe(id, slot, rpc.sources())).toEqual(value);
      expect(selected(value, slot).evidence_digests).toHaveLength(1);
      expect(originals(f)).toEqual(before);
    });

  it("accounts for successful execution without manufacturing a missing funding effect", async () => {
    const f = setup(); await f.buyerOriginal("fund");
    const rpc = await successfulOriginal(f.raw("fund"));
    await expect(f.mounted.orders.confirmBaseFunding(id, rpc.rpc())).rejects.toThrow("BULL_BASE_FUNDING_EVIDENCE_MISMATCH");
    const before = originals(f);
    const value = await f.mounted.recovery.observe(id, "fund", rpc.sources());
    expect(selected(value, "fund").state).toBe("finalized_success");
    expect(value.disposition).toMatchObject({ status: "funding_submitted", lock: null, terminal: null });
    expect(value.known_receipt_fee_lower_bound_wei).toBe("30100");
    expect(originals(f)).toEqual(before);
    expect(await observeBaseBullOriginalRevert(f.original("fund"), rpc.sources())).toBeNull();
  });

  it("keeps legacy revert bytes and digest stable while summing mixed outcomes once", async () => {
    const f = setup(); await f.buyerOriginal("approve"); await f.buyerOriginal("fund");
    const reverted = revertedOriginal(f.raw("approve"));
    const first = await f.mounted.recovery.observe(id, "approve", reverted.sources());
    const legacy = [...f.mounted.sql.exec<{ evidence_digest: string; body: string }>(
      "SELECT evidence_digest,body FROM bull_base_revert_observations_v1")][0];
    const golden = legacyGolden.cases.find(sample => sample.name === "complete_fee")!.witness;
    expect(legacy.evidence_digest).toBe(golden.evidence_digest);
    expect(legacy.body).toBe(JSON.stringify(golden));
    expect(f.reopen().recovery.read(id)).toEqual(first);
    const success = await successfulOriginal(f.raw("fund"));
    const combined = await f.mounted.recovery.observe(id, "fund", success.sources());
    expect(combined.known_receipt_fee_lower_bound_wei).toBe("60200");
    expect(selected(combined, "approve").state).toBe("finalized_revert");
    expect(selected(combined, "fund").state).toBe("finalized_success");
    expect(combined.known_retained_fee_bound_wei).toBe("805000");
    expect([...f.mounted.sql.exec("SELECT evidence_digest,body FROM bull_base_revert_observations_v1")]).toEqual([legacy]);
    expect(f.reopen().recovery.read(id)).toEqual(combined);
  });

  it("refines unknown success fees without inventing exact debit or double counting", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = await successfulOriginal(f.raw("approve"));
    const incomplete = rpc.sources((method, _args, value) => method === "eth_call" ? undefined
      : method === "eth_getTransactionReceipt" ? { ...rpc.receipt, l1Fee: undefined } : value);
    const first = await f.mounted.recovery.observe(id, "approve", incomplete);
    expect(selected(first, "approve")).toMatchObject({ state: "finalized_success", receipt_fee_lower_bound_wei: "30000",
      l1_fee_wei: null, observed_fee_total_wei: null, unresolved_fee_components: ["l1", "operator_exact_debit"] });
    const rotated = rpc.sources().map((source, index) => ({ ...source, id: "qualified-rotation-" + index })) as unknown as ReturnType<typeof rpc.sources>;
    const refined = await f.mounted.recovery.observe(id, "approve", rotated);
    expect(refined.known_receipt_fee_lower_bound_wei).toBe("30100");
    expect(selected(refined, "approve").evidence_digests).toHaveLength(2);
    expect(await f.mounted.recovery.observe(id, "approve", incomplete)).toEqual(refined);
    expect(refined.exact_consumed_total_wei).toBeNull();
    expect(f.reopen().recovery.read(id)).toEqual(refined);
  });

  it.each(["success", "revert"] as const)("rejects opposite execution outcomes after retained %s", async outcome => {
    const f = setup(); await f.buyerOriginal("approve");
    const good = await successfulOriginal(f.raw("approve")), bad = revertedOriginal(f.raw("approve"));
    const first = await f.mounted.recovery.observe(id, "approve", (outcome === "success" ? good : bad).sources());
    expect(selected(first, "approve").state).toBe(outcome === "success" ? "finalized_success" : "finalized_revert");
    await expect(f.mounted.recovery.observe(id, "approve", (outcome === "success" ? bad : good).sources()))
      .rejects.toThrow("BULL_RECOVERY_EVIDENCE_CONFLICT");
    expect(f.reopen().recovery.read(id)).toEqual(first);
  });

  it("rejects a changed successful receipt core and preserves the first durable proof", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = await successfulOriginal(f.raw("approve"));
    const first = await f.mounted.recovery.observe(id, "approve", rpc.sources());
    expect(selected(first, "approve").state).toBe("finalized_success");
    await expect(f.mounted.recovery.observe(id, "approve", rpc.sources((method, _args, value) =>
      method === "eth_getTransactionReceipt" ? { ...rpc.receipt, gasUsed: "0x7531" } : value)))
      .rejects.toThrow("BULL_RECOVERY_EVIDENCE_CONFLICT");
    expect(f.reopen().recovery.read(id)).toEqual(first);
  });

  it("includes compatible positive confirmation arriving during the fee read", async () => {
    const f = setup(), rpc = await fundingSuccess(f);
    let finish!: () => void, start!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { start = resolve; });
    const pending = f.mounted.recovery.observe(id, "fund", rpc.sources(async (method, _args, value) => {
      if (method === "eth_getTransactionReceipt") { start(); await gate; }
      return value;
    }));
    await started;
    expect((await f.mounted.orders.confirmBaseFunding(id, rpc.rpc())).status).toBe("funded");
    finish();
    const value = await pending;
    expect(selected(value, "fund").state).toBe("finalized_success");
    expect(value.disposition.lock?.block_hash).toBe(rpc.block.hash);
    expect(f.reopen().recovery.read(id)).toEqual(value);
  });

  it.each(["before", "after"] as const)("rejects a positive inclusion mismatch arriving %s the fee proof", async arrival => {
    const f = setup(), rpc = await fundingSuccess(f);
    const wrongHash = "0x" + "99".repeat(32);
    const change = (value: unknown): unknown => typeof value === "string" ? value === rpc.block.hash ? wrongHash : value
      : Array.isArray(value) ? value.map(change)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, change(item)])) : value;
    if (arrival === "after") {
      const result = await f.mounted.recovery.observe(id, "fund", rpc.sources());
      expect(selected(result, "fund").state).toBe("finalized_success");
    }
    expect((await f.mounted.orders.confirmBaseFunding(id, rpc.rpc((_method, _args, value) => change(value)))).status).toBe("funded");
    if (arrival === "before") await expect(f.mounted.recovery.observe(id, "fund", rpc.sources()))
      .rejects.toThrow("BULL_RECOVERY_EVIDENCE_CONFLICT");
    else expect(() => f.reopen().recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CONFLICT");
  });

  it.each(["fund", "attest", "settlement", "claim"] as const)("rejects malformed retained %s positive inclusion fields", async slot => {
    const { f, rpc } = await positive(slot);
    const value = await f.mounted.recovery.observe(id, slot, rpc.sources());
    expect(selected(value, slot).state).toBe("finalized_success");
    if (slot === "attest") {
      const saved = f.mounted.attest.read(id)!.receipt!;
      f.mounted.sql.exec("UPDATE bull_attestation_wallet_requests SET receipt=? WHERE order_id=?",
        JSON.stringify({ ...saved, transaction_index: String(saved.transaction_index) }), id);
    } else {
      const order = f.mounted.orders.read(id)!;
      const altered = JSON.parse(JSON.stringify(order));
      if (slot === "fund") altered.lock.block_number = String(order.lock!.block_number);
      if (slot === "settlement") altered.deferred_credit.transaction_index = "0";
      if (slot === "claim") altered.terminal.block_hash = "malformed-block-hash";
      f.mounted.sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id=?", JSON.stringify(altered), id);
    }
    expect(() => f.reopen().recovery.read(id)).toThrow(/BULL_RECOVERY_EVIDENCE_(CORRUPT|CONFLICT)/);
  });

  it("retains historical successful attestation fees after the live review changes", async () => {
    const { f, rpc } = await positive("attest");
    const order = f.mounted.orders.read(id)!;
    const updated = { ...order, review: { ...order.review!, receipt_id: "later-review" } };
    f.mounted.sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id=?", JSON.stringify(updated), id);
    const value = await f.mounted.recovery.observe(id, "attest", rpc.sources());
    expect(selected(value, "attest").state).toBe("finalized_success");
    expect(f.reopen().recovery.read(id)).toEqual(value);
  });

  it.each(["malformed", "noncanonical", "nonobject"] as const)("does not skip %s positive receipt evidence", async kind => {
    const { f, rpc } = await positive("fund");
    const value = await f.mounted.recovery.observe(id, "fund", rpc.sources());
    expect(selected(value, "fund").state).toBe("finalized_success");
    const order = f.mounted.orders.read(id)!;
    const transaction_hash = kind === "malformed" ? "invalid-hash" : "0x" + order.lock!.transaction_hash.slice(2).toUpperCase();
    f.mounted.sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id=?",
      JSON.stringify({ ...order, lock: kind === "nonobject" ? 0 : { ...order.lock!, transaction_hash } }), id);
    expect(() => f.reopen().recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CORRUPT");
  });

  it("checks every same-hash positive inclusion instead of accepting the first match", async () => {
    const { f, rpc } = await positive("settlement");
    const value = await f.mounted.recovery.observe(id, "settlement", rpc.sources());
    expect(selected(value, "settlement").state).toBe("finalized_success");
    const order = f.mounted.orders.read(id)!;
    const receipt = order.deferred_credit!.receipt;
    const updated = { ...order, observed_settlement: { receipt, caller: order.terms.payer,
      transaction_index: 1, block_timestamp_seconds: 96, review_receipt_id: null, review_chronology: "unproven" } };
    f.mounted.sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id=?", JSON.stringify(updated), id);
    expect(() => f.reopen().recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CONFLICT");
  });

  it("rejects success bytes hidden in the legacy revert store and a foreign claim association", async () => {
    const { f, rpc } = await positive("claim");
    const value = await f.mounted.recovery.observe(id, "claim", rpc.sources());
    expect(selected(value, "claim").state).toBe("finalized_success");
    const saved = [...f.mounted.sql.exec<{ evidence_digest: string; order_id: string; slot: string; request_id: string; transaction_hash: string; body: string }>(
      "SELECT * FROM bull_base_success_observations_v1")][0];
    f.mounted.sql.exec("INSERT INTO bull_base_revert_observations_v1(evidence_digest,order_id,slot,request_id,transaction_hash,body) VALUES(?,?,?,?,?,?)",
      saved.evidence_digest, saved.order_id, saved.slot, saved.request_id, saved.transaction_hash, saved.body);
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CORRUPT");
    f.mounted.sql.exec("DELETE FROM bull_base_revert_observations_v1");
    f.mounted.sql.exec("UPDATE bull_order_credit_claims SET order_id='foreign-order' WHERE claim_tx=?", saved.transaction_hash);
    expect(() => f.reopen().recovery.read(id)).toThrow("BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
  });

  it("detects misplaced success associations and self-consistently rehashed bad fee arithmetic", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = await successfulOriginal(f.raw("approve"));
    const value = await f.mounted.recovery.observe(id, "approve", rpc.sources());
    expect(selected(value, "approve").state).toBe("finalized_success");
    f.mounted.sql.exec("UPDATE bull_base_success_observations_v1 SET order_id='misplaced-order'");
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
    f.mounted.sql.exec("UPDATE bull_base_success_observations_v1 SET order_id=?", id);
    const saved = [...f.mounted.sql.exec<{ body: string }>("SELECT body FROM bull_base_success_observations_v1")][0];
    const { evidence_digest: _, ...body } = { ...JSON.parse(saved.body), receipt_fee_lower_bound_wei: "1" };
    f.mounted.sql.exec("UPDATE bull_base_success_observations_v1 SET evidence_digest=?,body=?", hash(body), JSON.stringify({ ...body, evidence_digest: hash(body) }));
    expect(() => f.reopen().recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CORRUPT");
    f.mounted.sql.exec("UPDATE bull_base_success_observations_v1 SET evidence_digest=?,body=?",
      selected(value, "approve").evidence_digests[0], saved.body);
    f.mounted.sql.exec("DELETE FROM bull_funded_orders WHERE order_id=?", id);
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_ORIGINAL_CHANGED");
  });

  it("keeps a separate permissionless payment out of local original fee accounting", async () => {
    const f = setup(), historical = await permissionlessRefundFixture(f);
    const before = await f.mounted.recovery.observe(historical.id, "settlement", revertedOriginal(historical.raw).sources());
    expect((await historical.orders.reconcileBaseSettlement(historical.id, historical.rpc)).status).toBe("refunded");
    const value = f.reopen().recovery.read(historical.id)!;
    expect(value.disposition.terminal?.transaction_hash).toBe(historical.terminal);
    expect(value.known_receipt_fee_lower_bound_wei).toBe(before.known_receipt_fee_lower_bound_wei);
    expect(value.exact_consumed_total_wei).toBeNull();
    expect(selected(value, "settlement").transaction_hash).not.toBe(historical.terminal);
  });
});
