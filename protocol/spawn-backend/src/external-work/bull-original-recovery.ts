import type { SqlLike } from "../common";
import type { BullFundedOrderStore, BullOrder } from "./bull-funded-order";
import { BullObservationQueue, type BullRecoveryEntry } from "./bull-observation-queue.ts";
import { BullProviderRateLimited } from "./bull-provider-rate.ts";

function isRecoveryRowError(error: unknown): boolean {
  return error instanceof Error && "code" in error &&
    (error.code === "BULL_ORDER_CORRUPT" ||
     error.code === "BULL_CROSS_RAIL_LOCK_INDEX_INVALID" ||
     error.code === "BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
}

// A terminal marker naming no transaction or agreement is inconsistent:
// blank-rendering text (whitespace, zero-width, Braille blank, NEL, control
// or format controls) passes a length check while naming nothing, unlike
// the visible-text guards beside it. Such a row stays eligible below.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115F\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleText = (value: unknown): value is string =>
  typeof value === "string" && value.replace(BLANK_RENDERING, "").trim().length > 0;

/** Existing order journal is authoritative. The host resolves the immutable room
 * binding from retained service/peer admission, never from a watcher payload.
 * A missing binding is operator-visible and never replaced with a guessed room. */
export class BullOriginalRecoverySource {
  private readonly sql: SqlLike;
  private readonly orders: Pick<BullFundedOrderStore, "read">;
  private readonly room: (order: BullOrder) => string | null;
  constructor(sql: SqlLike, orders: Pick<BullFundedOrderStore, "read">, room: (order: BullOrder) => string | null) {
    this.sql = sql;
    this.orders = orders;
    this.room = room;
  }
  lookup(orderId: string): BullRecoveryEntry {
    let order: BullOrder | null;
    try {
      order = this.orders.read(orderId);
    } catch (error) {
      if (isRecoveryRowError(error))
        return { orderId, disposition: "corrupt" };
      throw error; // infrastructure failures must roll back the page, not skip it
    }
    if (!order || order.terms?.order_id !== orderId) return { orderId, disposition: "corrupt" };
    // This is polling eligibility, NOT authority to release a liability or slot.
    // Inconsistent terminal markers remain eligible for reconciliation/inspection.
    if (order.terminal && order.settlement_check === "confirmed" && order.lock && hasVisibleText(order.funding_tx) &&
        hasVisibleText(order.terminal.transaction_hash) &&
        hasVisibleText(order.terminal.agreement_id) &&
        order.terminal.agreement_id === order.lock.agreement_id && order.lock.transaction_hash === order.funding_tx &&
        ((order.terminal.kind === "refund" && order.status === "refunded") ||
         (order.terminal.kind === "release" && (order.status === "released" ||
          (order.status === "released_unreviewed" && order.observed_settlement?.review_chronology === "unproven" &&
           order.observed_settlement.receipt?.kind === "release" &&
           order.observed_settlement.receipt?.agreement_id === order.terminal.agreement_id)))))
      return { orderId, disposition: "terminal" };
    if (!order.funding_tx) return { orderId, disposition: "inactive" };
    const roomId = this.room(order);
    return roomId ? { orderId, roomId, disposition: "eligible" } : { orderId, disposition: "unbound" };
  }
  /** Provider references are lookup hints only. The indexed row must still
   * match the canonical retained funding lock; no association is created here.
   * A callback before funding readback is recovered by the ordinary sweep. */
  lookupAgreement(chain: string, agreementId: string): BullRecoveryEntry | null {
    const found = Array.from(this.sql.exec<{ order_id: string }>(
      "SELECT order_id FROM bull_funded_orders WHERE chain=? AND agreement_id=? LIMIT 2", chain, agreementId,
    ));
    if (found.length !== 1) return null;
    let order: BullOrder | null;
    try { order = this.orders.read(found[0].order_id); }
    catch (error) {
      if (isRecoveryRowError(error))
        return { orderId: found[0].order_id, disposition: "corrupt" };
      throw error;
    }
    if (!order || order.terms?.order_id !== found[0].order_id ||
        order.terms.chain !== chain || !order.funding_tx ||
        order.lock?.agreement_id !== agreementId || order.lock.transaction_hash !== order.funding_tx) return null;
    return this.lookup(found[0].order_id);
  }
  page(after: string | null, limit: number): BullRecoveryEntry[] {
    const rows = after === null
      ? this.sql.exec<{ order_id: string }>("SELECT order_id FROM bull_funded_orders ORDER BY order_id LIMIT ?", limit)
      : this.sql.exec<{ order_id: string }>("SELECT order_id FROM bull_funded_orders WHERE order_id>? ORDER BY order_id LIMIT ?", after, limit);
    return Array.from(rows, row => this.lookup(row.order_id));
  }
}

type Observation = (orderId: string, stillCurrent: () => boolean) => Promise<"checked" | "retry">;
/** Host supplies the existing independent original verifier (including any pinned
 * credit claim recovery). A checked wake can still represent an unresolved original;
 * periodic rescan is the source of truth. Never signs, admits, pays or creates orders. */
export async function runBullOriginalObservation(queue: BullObservationQueue, source: BullOriginalRecoverySource, observe: Observation, now: () => number) {
  const lease = queue.claim(now());
  if (!lease) return "idle" as const;
  const current = () => queue.current(lease, now());
  const original = source.lookup(lease.orderId);
  if (!current()) return "stale" as const;
  if (original.disposition === "terminal")
    return queue.finish(lease, now(), { kind: "observed" }) ? "checked" as const : "stale" as const;
  if (original.disposition !== "eligible" || original.roomId !== lease.roomId) {
    return queue.finish(lease, now(), { kind: "retry" }) ? "binding_blocked" as const : "stale" as const;
  }
  try {
    const result = await observe(lease.orderId, current);
    if (result !== "checked" && result !== "retry") throw new Error("Unknown Bull observation result");
    return queue.finish(lease, now(), { kind: result === "checked" ? "observed" : "retry" }) ? result : "stale" as const;
  } catch (error) {
    if (!(error instanceof BullProviderRateLimited)) {
      // Retain this wake and its retry delay while yielding reserved capacity.
      // Exact lease fencing prevents a late failure from changing a newer attempt.
      queue.finish(lease, now(), { kind: "retry" });
      throw error;
    }
    const at = now();
    return queue.finish(lease, at, { kind: "throttled", retryAfterMs: Math.max(0, error.retryAtMs - at) }) ? "throttled" as const : "stale" as const;
  }
}
