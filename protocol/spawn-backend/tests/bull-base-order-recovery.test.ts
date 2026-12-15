import { afterEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import type { BullBaseOrderRecovery, BullBaseRecoverySlot } from "../src/external-work/bull-base-order-recovery";
import { id, permissionlessRefundFixture, q, revertedOriginal, walletFixture, word } from "./bull-base-order-recovery-fixture";

const fixtures: ReturnType<typeof walletFixture>[] = [];
function setup() { const f = walletFixture(); fixtures.push(f); return f; }
afterEach(() => { fixtures.splice(0).forEach(f => f.close()); vi.restoreAllMocks(); });
const selected = (read: BullBaseOrderRecovery, slot: BullBaseRecoverySlot) => read.originals.find(row => row.slot === slot)!;
function originalRows(f: ReturnType<typeof walletFixture>) {
  return ["bull_funded_orders", "bull_buyer_wallet_requests", "bull_attestation_wallet_requests",
    "bull_settlement_wallet_requests", "bull_credit_wallet_requests", "bull_attestation_fee_coverage"]
    .map(table => [table, [...f.mounted.sql.exec("SELECT * FROM " + table + " ORDER BY order_id")]]);
}

describe("durable exact-original Base recovery accounting", () => {
  it.each(["approve", "fund", "attest", "settlement", "claim"] as const)
    ("retains a production-journal %s revert through restart without altering originals", async slot => {
      const f = setup();
      if (slot === "approve" || slot === "fund") await f.buyerOriginal(slot);
      else if (slot === "attest") await f.attestOriginal();
      else if (slot === "settlement") await f.settlementOriginal();
      else await f.claimOriginal();
      const original = f.original(slot), raw = f.raw(slot), rpc = revertedOriginal(raw);
      const before = originalRows(f);
      f.expire(); f.revoke();
      const result = await f.mounted.recovery.observe(id, slot, rpc.sources());
      expect(selected(result, slot)).toMatchObject({ state: "finalized_revert",
        request_id: original.request.request_id, transaction_hash: original.transaction_hash,
        nonce_consumed: true, execution_fee_wei: "30000",
        inclusion: { block_hash: rpc.block.hash, block_number: "48", transaction_index: "0" },
        receipt_fee_lower_bound_wei: "30100", l1_fee_wei: "100", operator_fee_observed_wei: "25",
        observed_fee_total_wei: "30125", unresolved_fee_components: ["operator_exact_debit"] });
      expect(result).toMatchObject({ coverage: "retained_local_originals_only", history_complete: false,
        known_receipt_fee_lower_bound_wei: "30100", exact_consumed_total_wei: null,
        reservation_disposition: "retain", replacement_authorized: false });
      expect(originalRows(f)).toEqual(before);
      expect(JSON.stringify(result)).not.toContain(raw);
      expect(JSON.stringify(result)).not.toContain(original.request.unsigned_transaction);
      expect(f.mandate.allows).not.toHaveBeenCalled();
      expect(f.mandate.signOnly).not.toHaveBeenCalled();
      expect(f.mandate.submitWithinFeeBound).not.toHaveBeenCalled();
      expect(f.reopen().recovery.read(id)).toEqual(result);
      expect(await f.mounted.recovery.observe(id, slot, rpc.sources())).toEqual(result);
      expect(selected(result, slot).evidence_digests).toHaveLength(1);
      expect(originalRows(f)).toEqual(before);
    });

  it.each(["abc", "1.25"])("refuses a stored max_gas_cost_wei of %s as a typed order mismatch, not a raw BigInt SyntaxError", async max_gas_cost_wei => {
    const f = setup();
    const row = [...f.mounted.sql.exec<{ body: string }>(
      "SELECT body FROM bull_funded_orders WHERE order_id=?", id)][0];
    const order = JSON.parse(row.body);
    order.terms = { ...order.terms, max_gas_cost_wei };
    order.order_digest = hash(order.terms);
    f.mounted.sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id=?",
      JSON.stringify(order), id);
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_ORDER_MISMATCH");
  });

  it("keeps absent history unknown and unsigned maxima retained", async () => {
    const f = setup();
    expect(f.mounted.recovery.read("missing-order")).toBeNull();
    const empty = f.mounted.recovery.read(id)!;
    expect(empty.known_retained_fee_bound_wei).toBeNull();
    expect(empty.known_receipt_fee_lower_bound_wei).toBeNull();
    expect(empty.originals).toHaveLength(5);
    expect(empty.originals.every(row => row.state === "not_recorded" && row.retained_fee_bound_wei === null)).toBe(true);
    await f.buyerOriginal("approve", false);
    const pending = f.mounted.recovery.read(id)!;
    expect(selected(pending, "approve")).toMatchObject({ state: "unsigned", retained_fee_bound_wei: "402000",
      receipt_fee_lower_bound_wei: null, transaction_hash: null });
    expect(pending.history_complete).toBe(false);
    const rpc = vi.fn(async () => { throw Error("No RPC for an unsigned original"); });
    await expect(f.mounted.recovery.observe(id, "approve", [{ id: "a", rpc }, { id: "b", rpc: vi.fn(rpc) }]))
      .rejects.toThrow("BULL_RECOVERY_SIGNED_ORIGINAL_REQUIRED");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refines unknown fees and rotates qualified sources without double-counting or erasing evidence", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    const incomplete = rpc.sources((method, _args, value) => method === "eth_call" ? undefined
      : method === "eth_getTransactionReceipt" ? { ...rpc.receipt, l1Fee: undefined } : value);
    const first = await f.mounted.recovery.observe(id, "approve", incomplete);
    expect(selected(first, "approve")).toMatchObject({ receipt_fee_lower_bound_wei: "30000", l1_fee_wei: null,
      operator_fee_observed_wei: null, observed_fee_total_wei: null,
      unresolved_fee_components: ["l1", "operator_exact_debit"] });
    const sources = rpc.sources().map((source, index) => ({ ...source, id: "replacement-node-" + index })) as unknown as ReturnType<typeof rpc.sources>;
    const refined = await f.mounted.recovery.observe(id, "approve", sources);
    expect(refined.known_receipt_fee_lower_bound_wei).toBe("30100");
    expect(selected(refined, "approve").evidence_digests).toHaveLength(2);
    expect(await f.mounted.recovery.observe(id, "approve", incomplete)).toEqual(refined);
    expect(f.reopen().recovery.read(id)).toEqual(refined);
  });

  it("accepts the minimal r and s quantities that nodes return for a signature with a leading zero", async () => {
    // This synthetic gas limit gives the approve signature an s value with a leading zero nibble.
    const f = setup(); await f.buyerOriginal("approve", true, "400001");
    const rpc = revertedOriginal(f.raw("approve"));
    const minimal = { r: q(BigInt(rpc.mined.r)), s: q(BigInt(rpc.mined.s)) };
    expect(minimal.s).not.toBe(rpc.mined.s);
    const result = await f.mounted.recovery.observe(id, "approve", rpc.sources((method, _args, value) =>
      method === "eth_getTransactionByHash" ? { ...(value as object), ...minimal } : value));
    expect(selected(result, "approve")).toMatchObject({ state: "finalized_revert", nonce_consumed: true,
      retained_fee_bound_wei: "402001", receipt_fee_lower_bound_wei: "30100" });
  });

  it("leaves unavailable, successful and disagreeing observations unresolved without changing holds", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve")), before = originalRows(f);
    for (const status of ["missing", "success", "disagree"] as const) {
      const bad = rpc.rpc((method, _args, value) => method !== "eth_getTransactionReceipt" ? value
        : status === "missing" ? null : { ...rpc.receipt, ...(status === "success" ? { status: "0x1" } : { l1Fee: "0x65" }) });
      const result = await f.mounted.recovery.observe(id, "approve", [{ id: "node-a", rpc: rpc.rpc() }, { id: "node-b", rpc: bad }]);
      expect(selected(result, "approve").state).toBe("unresolved");
      expect(result.known_receipt_fee_lower_bound_wei).toBeNull();
      expect(originalRows(f)).toEqual(before);
    }
  });

  it("rejects a contradictory retained receipt and preserves the earlier proof", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    const first = await f.mounted.recovery.observe(id, "approve", rpc.sources());
    const conflict = rpc.sources((method, _args, value) => method === "eth_getTransactionReceipt" ? { ...rpc.receipt, l1Fee: "0x65" } : value);
    await expect(f.mounted.recovery.observe(id, "approve", conflict)).rejects.toThrow("BULL_RECOVERY_EVIDENCE_CONFLICT");
    expect(f.mounted.recovery.read(id)).toEqual(first);
    expect(f.reopen().recovery.read(id)).toEqual(first);
  });

  it("keeps an observed additional-fee overrun visible without releasing a reservation", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    const result = await f.mounted.recovery.observe(id, "approve", rpc.sources((method, _args, value) => method === "eth_call" ? word(9000) : value));
    expect(selected(result, "approve")).toMatchObject({ observed_fee_bound_exceeded: true,
      retained_fee_bound_wei: "402000", receipt_fee_lower_bound_wei: "30100", observed_fee_total_wei: "39100" });
    expect(result.known_retained_fee_bound_wei).toBe("402000");
    expect(result.known_receipt_fee_lower_bound_wei).toBe("30100");
    expect(result.exact_consumed_total_wei).toBeNull();
  });

  it.each(["original", "order"] as const)("fences substituted %s identity after RPC", async change => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    let finish!: () => void, start!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { start = resolve; });
    const pending = f.mounted.recovery.observe(id, "approve", rpc.sources(async (method, _args, value) => {
      if (method === "eth_getTransactionReceipt") { start(); await gate; }
      return value;
    }));
    await Promise.race([started, pending.then(() => undefined)]);
    if (change === "original") {
      const { request_id: _, ...body } = f.original("approve").request;
      const revised = { ...body, additional_fee_bound_wei: "2001" };
      f.mounted.sql.exec("UPDATE bull_buyer_wallet_requests SET body=?,gas_bound=? WHERE order_id=? AND step='approve'",
        JSON.stringify({ ...revised, request_id: hash(revised) }), "402001", id);
    } else {
      const order = f.mounted.orders.read(id)!;
      order.approvals.buyer.receipt_id = "substituted-approval";
      f.mounted.sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id=?", JSON.stringify(order), id);
    }
    finish();
    await expect(pending).rejects.toThrow("BULL_RECOVERY_ORIGINAL_CHANGED");
    expect([...f.mounted.sql.exec("SELECT * FROM bull_base_revert_observations_v1")]).toHaveLength(0);
  });

  it("includes a legitimate new peer hold committed while the original is being observed", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    let finish!: () => void, start!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { start = resolve; });
    const pending = f.mounted.recovery.observe(id, "approve", rpc.sources(async (method, _args, value) => {
      if (method === "eth_getTransactionReceipt") { start(); await gate; }
      return value;
    }));
    await Promise.race([started, pending.then(() => undefined)]);
    await f.buyerOriginal("fund", false); finish();
    const result = await pending;
    expect(result.known_retained_fee_bound_wei).toBe("805000");
    expect(result.known_receipt_fee_lower_bound_wei).toBe("30100");
    expect(selected(result, "fund")).toMatchObject({ state: "unsigned", retained_fee_bound_wei: "403000" });
  });

  it("fails closed when a retained witness or its original journal becomes corrupt", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    await f.mounted.recovery.observe(id, "approve", rpc.sources());
    const saved = [...f.mounted.sql.exec<{ body: string }>("SELECT body FROM bull_base_revert_observations_v1")][0];
    const witness = JSON.parse(saved.body);
    const { evidence_digest: _, ...body } = { ...witness, receipt_fee_lower_bound_wei: "1" };
    f.mounted.sql.exec("UPDATE bull_base_revert_observations_v1 SET evidence_digest=?,body=?",
      hash(body), JSON.stringify({ ...body, evidence_digest: hash(body) }));
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CORRUPT");
    f.mounted.sql.exec("DELETE FROM bull_base_revert_observations_v1");
    f.mounted.sql.exec("UPDATE bull_buyer_wallet_requests SET body='{}' WHERE order_id=?", id);
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_WALLET_REQUEST_CORRUPT");
  });

  it("refuses a revert that contradicts an already verified positive original", async () => {
    const f = setup(); await f.funded();
    const rpc = revertedOriginal(f.raw("fund"));
    await expect(f.mounted.recovery.observe(id, "fund", rpc.sources())).rejects.toThrow("BULL_RECOVERY_EVIDENCE_CONFLICT");
    expect(f.mounted.orders.read(id)!.status).toBe("funded");
    expect([...f.mounted.sql.exec("SELECT * FROM bull_base_revert_observations_v1")]).toHaveLength(0);
  });

  it("keeps a separately reconciled permissionless payment visible beside the reverted local original", async () => {
    const f = setup(), historical = await permissionlessRefundFixture(f);
    const rpc = revertedOriginal(historical.raw);
    const first = await f.mounted.recovery.observe(historical.id, "settlement", rpc.sources());
    expect(first.disposition.terminal).toBeNull();
    const paid = await historical.orders.reconcileBaseSettlement(historical.id, historical.rpc);
    expect(paid.status).toBe("refunded");
    expect(paid.observed_settlement?.receipt.transaction_hash).toBe(historical.terminal);
    const result = f.reopen().recovery.read(historical.id)!;
    expect(selected(result, "settlement").state).toBe("finalized_revert");
    expect(result.disposition.status).toBe("refunded");
    expect(result.disposition.terminal?.transaction_hash).toBe(historical.terminal);
    expect(result.disposition.settlement_intent?.transaction_hash).not.toBe(historical.terminal);
    expect(result.known_receipt_fee_lower_bound_wei).toBe("30100");
    expect(result.exact_consumed_total_wei).toBeNull();
    expect(result.replacement_authorized).toBe(false);
  });

  it("rejects a later same-hash positive receipt during readback", async () => {
    const f = setup(); await f.buyerOriginal("fund");
    const rpc = revertedOriginal(f.raw("fund"));
    await f.mounted.recovery.observe(id, "fund", rpc.sources());
    await f.mounted.orders.confirmFunding(id, async () => ({
      transaction_hash: f.original("fund").transaction_hash!, block_hash: rpc.block.hash,
      block_number: 48, agreement_id: "21",
    }));
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CONFLICT");
    expect([...f.mounted.sql.exec("SELECT * FROM bull_base_revert_observations_v1")]).toHaveLength(1);
  });

  it("rejects duplicate original associations and detached retained history", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    await f.mounted.recovery.observe(id, "approve", rpc.sources());
    const saved = [...f.mounted.sql.exec<{ evidence_digest: string; order_id: string; slot: string; request_id: string; transaction_hash: string; body: string }>(
      "SELECT * FROM bull_base_revert_observations_v1")][0];
    f.mounted.sql.exec("INSERT INTO bull_base_revert_observations_v1(evidence_digest,order_id,slot,request_id,transaction_hash,body) VALUES(?,?,?,?,?,?)",
      hash("foreign-proof"), "different-order", "fund", saved.request_id, saved.transaction_hash, saved.body);
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
    f.mounted.sql.exec("DELETE FROM bull_base_revert_observations_v1 WHERE order_id='different-order'");
    f.mounted.sql.exec("DELETE FROM bull_buyer_wallet_requests WHERE order_id=?", id);
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CORRUPT");
  });

  it("cannot hide retained evidence by moving its order lookup association", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    await f.mounted.recovery.observe(id, "approve", rpc.sources());
    f.mounted.sql.exec("UPDATE bull_base_revert_observations_v1 SET order_id='misplaced-order'");
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
    await expect(f.mounted.recovery.observe(id, "approve", rpc.sources()))
      .rejects.toThrow("BULL_RECOVERY_ORIGINAL_ASSOCIATION_CONFLICT");
    expect([...f.mounted.sql.exec("SELECT * FROM bull_base_revert_observations_v1")]).toHaveLength(1);
    expect(f.original("approve").transaction_hash).toBe(rpc.receipt.transactionHash);
  });
  it("refuses an oversized retained witness body before parsing it", async () => {
    const f = setup(); await f.buyerOriginal("approve");
    const rpc = revertedOriginal(f.raw("approve"));
    await f.mounted.recovery.observe(id, "approve", rpc.sources());
    // The writer only stores JSON.stringify(witness), whose schema-bounded
    // fields fit in a few kilobytes. A padded legacy/damaged row must fail
    // closed as corrupt instead of being materialized and parsed in full
    // on every recovery read.
    f.mounted.sql.exec(
      "UPDATE bull_base_revert_observations_v1 SET body=body || printf('%.*c',1000000,' ')");
    expect(() => f.mounted.recovery.read(id)).toThrow("BULL_RECOVERY_EVIDENCE_CORRUPT");
  });
});
