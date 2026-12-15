import { DomainError, hash, rows, type SqlLike } from "../common";
import { bullHireChains } from "./bull-hire";
import type { BullFundedOrderStore, BullOrder } from "./bull-funded-order";

const states = [
  "funding_intent", "funding_submitted", "funded_expired", "funded",
  "delivered", "reviewed", "settlement_intent", "released_unreviewed",
  "released", "refunded",
] as const;
const exposures = [
  "unsubmitted", "effect_unknown", "locked", "deferred_credit",
  "released", "refunded", "unclassified",
] as const;
const holdReasons = [
  "BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT", "BULL_CROSS_RAIL_LOCK_INDEX_INVALID",
] as const;
type State = typeof states[number];
export type BullOperationalExposure = typeof exposures[number];

/** Facts supplied by the existing trusted host authorities, from the same
 * consistent storage snapshot as the original. No provider webhook, caller
 * assertion, queue lease or absent RPC result may manufacture these facts. */
export interface BullOperationalFacts {
  roomKey: string | null;
  reservedAtMs: number | null;
  capacityHeld: boolean | null;
  exposure: BullOperationalExposure;
}
type FactsReader = (order: BullOrder) => BullOperationalFacts | null;
type Counters = {
  originals: number;
  byState: Record<State, number>;
  byExposure: Record<BullOperationalExposure, number>;
  heldCapacity: number;
  unknownCapacity: number;
  unresolvedOriginals: number;
  unknownUnresolvedAge: number;
  oldestKnownUnresolvedAgeMs: number | null;
  inconsistentFacts: number;
};
type Asset = {
  chain: string;
  token: string;
  currency: string;
  recordedMicro: Record<State, bigint>;
  exposureMicro: Record<BullOperationalExposure, bigint>;
};

function zero<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map(key => [key, 0])) as Record<K, number>;
}
function amounts<K extends string>(keys: readonly K[]): Record<K, bigint> {
  return Object.fromEntries(keys.map(key => [key, 0n])) as Record<K, bigint>;
}
function counters(): Counters {
  return {
    originals: 0, byState: zero(states), byExposure: zero(exposures),
    heldCapacity: 0, unknownCapacity: 0, unresolvedOriginals: 0,
    unknownUnresolvedAge: 0, oldestKnownUnresolvedAgeMs: null, inconsistentFacts: 0,
  };
}
const strings = <K extends string>(values: Record<K, bigint>) =>
  Object.fromEntries(Object.entries<bigint>(values).map(([key, value]) => [key, value.toString()])) as Record<K, string>;

function originalAmount(order: BullOrder, id: string, chain: string) {
  const terms = order.terms;
  if (!terms || terms.order_id !== id || terms.chain !== chain ||
      !Object.hasOwn(bullHireChains, terms.chain) ||
      !states.includes(order.status) || order.order_digest !== hash(terms) ||
      typeof terms.amount_micro !== "string" || !/^[1-9]\d{0,77}$/.test(terms.amount_micro))
    return null;
  const pin = bullHireChains[terms.chain];
  if (terms.chain_id !== pin.id || terms.token !== pin.token ||
      terms.contract !== pin.agreement || terms.currency !== pin.asset) return null;
  return BigInt(terms.amount_micro);
}

/** Sanity checks only: the host must independently establish exposure using
 * its existing verifier. These tests cannot upgrade unclassified evidence. */
function compatible(order: BullOrder, exposure: BullOperationalExposure) {
  const originalLock = typeof order.funding_tx === "string" && order.funding_tx.length > 0 &&
    !!order.lock && order.lock.transaction_hash === order.funding_tx &&
    typeof order.lock.agreement_id === "string" && order.lock.agreement_id.length > 0;
  switch (exposure) {
    case "unclassified": return true;
    case "unsubmitted": return order.status === "funding_intent" && !order.funding_tx && !order.lock && !order.terminal && !order.deferred_credit;
    case "effect_unknown": return !!order.funding_tx && !(order.terminal && order.settlement_check === "confirmed");
    case "locked": return originalLock && !order.terminal && !order.deferred_credit;
    case "deferred_credit": return originalLock && !!order.deferred_credit && !order.terminal && order.settlement_check === "credit_unclaimed";
    case "released":
    case "refunded":
      // Mirror the terminal predicate capacity accounting and recovery use:
      // a confirmed transfer names its transaction, and a release nobody
      // reviewed is only the observed settlement whose receipt is this
      // agreement's release with unproven review chronology. Anything less
      // stays unclassified (and unresolved) instead of reporting resolved.
      return order.settlement_check === "confirmed" && originalLock && !!order.lock && !!order.terminal &&
        typeof order.terminal.transaction_hash === "string" && order.terminal.transaction_hash.length > 0 &&
        order.terminal.agreement_id === order.lock.agreement_id &&
        order.terminal.kind === (exposure === "released" ? "release" : "refund") &&
        (exposure === "refunded" ? order.status === "refunded" :
          order.status === "released" ||
          (order.status === "released_unreviewed" &&
            order.observed_settlement?.review_chronology === "unproven" &&
            order.observed_settlement.receipt?.kind === "release" &&
            order.observed_settlement.receipt?.agreement_id === order.terminal.agreement_id));
    default: return false;
  }
}
function normalize(order: BullOrder, facts: BullOperationalFacts | null, now: number) {
  const roomKey = typeof facts?.roomKey === "string" && /^[A-Za-z0-9:_-]{1,256}$/.test(facts.roomKey) ? facts.roomKey : null;
  const capacityHeld = typeof facts?.capacityHeld === "boolean" ? facts.capacityHeld : null;
  const reservedAtMs = typeof facts?.reservedAtMs === "number" &&
    Number.isSafeInteger(facts.reservedAtMs) && facts.reservedAtMs >= 0 && facts.reservedAtMs <= now ? facts.reservedAtMs : null;
  const exposure = facts && exposures.includes(facts.exposure) && compatible(order, facts.exposure)
    ? facts.exposure : "unclassified";
  const inconsistent = facts !== null && (
    (facts.roomKey !== null && roomKey === null) ||
    (facts.capacityHeld !== null && capacityHeld === null) ||
    (facts.reservedAtMs !== null && reservedAtMs === null) ||
    exposure !== facts.exposure
  );
  return { roomKey, capacityHeld, reservedAtMs, exposure, inconsistent };
}
function accumulate(total: Counters, order: BullOrder, facts: ReturnType<typeof normalize>, now: number) {
  total.originals++;
  total.byState[order.status]++;
  total.byExposure[facts.exposure]++;
  if (facts.capacityHeld === true) total.heldCapacity++;
  if (facts.capacityHeld === null) total.unknownCapacity++;
  if (facts.inconsistent) total.inconsistentFacts++;
  // A confirmed transfer and authoritative capacity release are distinct.
  // A reservation, unknown effect or unresolved capacity is still operationally open.
  const unresolved = (facts.exposure !== "released" && facts.exposure !== "refunded") || facts.capacityHeld !== false;
  if (!unresolved) return;
  total.unresolvedOriginals++;
  if (facts.reservedAtMs === null) total.unknownUnresolvedAge++;
  else total.oldestKnownUnresolvedAgeMs = Math.max(total.oldestKnownUnresolvedAgeMs ?? 0, now - facts.reservedAtMs);
}

/** Operator-only consistent snapshot of a bounded journal prefix. No new
 * financial decision, ledger, quote or payment; no raw order IDs, wallets,
 * artifact inputs, or receipt hashes in the aggregate output. Incomplete
 * coverage and unknown authority remain explicit, never report as zero. */
export function readBullOperationsSnapshot(
  sql: SqlLike,
  transaction: <T>(fn: () => T) => T,
  journal: Pick<BullFundedOrderStore, "read">,
  authority: FactsReader,
  now: number,
  maxOriginals: number,
) {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(maxOriginals) || maxOriginals < 1 || maxOriginals > 10_000)
    throw new RangeError("Invalid Bull operations snapshot bound");
  return transaction(() => {
    const ids = rows<{ order_id: string; chain: string }>(sql,
      "SELECT order_id,chain FROM bull_funded_orders ORDER BY order_id LIMIT ?", maxOriginals + 1);
    const complete = ids.length <= maxOriginals;
    const totals = counters(), rooms = new Map<string | null, Counters>();
    const assets = new Map<string, Asset>();
    const heldOriginals = {
      count: 0, byReason: zero(holdReasons),
      principalByAsset: null, capacityHeld: null, oldestUnresolvedAgeMs: null,
    };
    let corruptOriginals = 0, missingRoom = 0;
    for (const item of ids.slice(0, maxOriginals)) {
      let order: BullOrder | null;
      try { order = journal.read(item.order_id); }
      catch (error) {
        if (!(error instanceof DomainError)) throw error;
        if (error.code === "BULL_ORDER_CORRUPT") { corruptOriginals++; continue; }
        if (error.code === "BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT" || error.code === "BULL_CROSS_RAIL_LOCK_INDEX_INVALID") {
          heldOriginals.count++;
          heldOriginals.byReason[error.code]++;
          continue;
        }
        throw error;
      }
      const micro = order ? originalAmount(order, item.order_id, item.chain) : null;
      if (!order || micro === null) { corruptOriginals++; continue; }
      const facts = normalize(order, authority(order), now);
      accumulate(totals, order, facts, now);
      if (facts.roomKey === null) missingRoom++;
      let room = rooms.get(facts.roomKey);
      if (!room) { room = counters(); rooms.set(facts.roomKey, room); }
      accumulate(room, order, facts, now);
      const { chain, token, currency } = order.terms;
      const key = JSON.stringify([chain, token, currency]);
      let asset = assets.get(key);
      if (!asset) {
        asset = { chain, token, currency, recordedMicro: amounts(states), exposureMicro: amounts(exposures) };
        assets.set(key, asset);
      }
      asset.recordedMicro[order.status] += micro;
      asset.exposureMicro[facts.exposure] += micro;
    }
    return {
      schema: "spawn.bull-operations.v1" as const,
      asOfMs: now,
      coverage: { complete, examined: Math.min(ids.length, maxOriginals), omittedAtLeast: complete ? 0 : 1, corruptOriginals, missingRoom },
      heldOriginals,
      totals,
      rooms: Array.from(rooms, ([roomKey, values]) => ({ roomKey, ...values })),
      principalByAsset: Array.from(assets.values(), asset => ({
        chain: asset.chain, token: asset.token, currency: asset.currency,
        recordedMicro: strings(asset.recordedMicro), exposureMicro: strings(asset.exposureMicro),
      })),
    };
  });
}
