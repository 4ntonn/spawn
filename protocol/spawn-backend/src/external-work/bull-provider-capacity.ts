import { assert, rows, type SqlLike } from "../common";
import { baseBullOrderCrossRailHeldSql, baseBullX402SellerScopeSql, hasBaseBullX402Journal } from "./bull-cross-rail-lock";
import { idSchema } from "./contracts";

// An original with uncertain payment keeps its slot. The host records a terminal transfer
// only after it verifies canonical chain evidence, including a later beneficiary claim.
const openOrder = `CASE WHEN json_extract(body,'$.settlement_check')='confirmed'
  AND json_type(body,'$.terminal.transaction_hash')='text'
  AND (
    (json_extract(body,'$.status')='refunded' AND json_extract(body,'$.terminal.kind')='refund')
    OR (json_extract(body,'$.status')='released' AND json_extract(body,'$.terminal.kind')='release')
    OR (json_extract(body,'$.status')='released_unreviewed'
      AND json_extract(body,'$.terminal.kind')='release'
      AND json_extract(body,'$.observed_settlement.receipt.kind')='release'
      AND json_extract(body,'$.observed_settlement.review_chronology')='unproven'
      AND json_extract(body,'$.observed_settlement.receipt.agreement_id')=json_extract(body,'$.terminal.agreement_id'))
  ) THEN 0 ELSE 1 END=1`;
const sellerKey = "json_extract(body,'$.terms.seller_installation')";

export function indexOpenBullOrders(sql: SqlLike) {
  sql.exec(
    "CREATE INDEX IF NOT EXISTS bull_open_order_slots_by_seller ON bull_funded_orders(" +
      sellerKey +
      ") WHERE " +
      openOrder,
  );
  // Keep the terminal-history scan seller-local and use the opposite
  // journal's unique original indexes for collision probes. No JSON repair,
  // automatic release or second financial journal.
  sql.exec("CREATE INDEX IF NOT EXISTS bull_terminal_order_slots_by_seller ON bull_funded_orders("+
    sellerKey+") WHERE NOT ("+openOrder+")");
  sql.exec("DROP INDEX IF EXISTS bull_open_orders_by_seller");
}

export function activeBullOrders(sql: SqlLike, seller: string) {
  idSchema.parse(seller);
  if (
    !rows(
      sql,
      "SELECT name FROM sqlite_master WHERE type='table' AND name='bull_funded_orders'",
    ).length
  )
    return 0;
  if(!hasBaseBullX402Journal(sql))return rows<{ count: number }>(
    sql,
    "SELECT count(*) AS count FROM bull_funded_orders WHERE " +
      sellerKey + "=? AND " + openOrder,
    seller,
  )[0].count;
  // A single aggregate snapshot of the retained slot obligations, not a
  // count of distinct payments. A legacy collision conservatively holds
  // both rails. Every issued x402 offer remains held until a separately
  // qualified original disposition/no-effect transition exists; expiry
  // or absence of a candidate is not proof that nobody paid the offer.
  // Unknown seller scope cannot be assigned to another provider.
  const result=rows<{count:number;unknown_scope:number}>(sql,
    "SELECT (SELECT count(*) FROM bull_funded_orders WHERE "+sellerKey+"=? AND "+openOrder+") + "+
    "(SELECT count(*) FROM bull_funded_orders WHERE "+sellerKey+"=? AND NOT ("+openOrder+") AND "+baseBullOrderCrossRailHeldSql+") + "+
    "(SELECT count(*) FROM bull_x402_nonce_journal WHERE ("+baseBullX402SellerScopeSql+")=?) AS count, "+
    "EXISTS(SELECT 1 FROM bull_x402_nonce_journal WHERE ("+baseBullX402SellerScopeSql+") IS NULL LIMIT 1) AS unknown_scope",
    seller,seller,seller,
  )[0];
  assert(result&&result.unknown_scope===0,"BULL_CROSS_RAIL_CAPACITY_SCOPE_UNKNOWN",409);
  assert(Number.isSafeInteger(result.count)&&result.count>=0,"BULL_CROSS_RAIL_CAPACITY_INVALID",500);
  return result.count;
}

export function bullOrderCapacityHeld(sql: SqlLike, orderId: string): boolean | null {
  const predicate=hasBaseBullX402Journal(sql)?"("+openOrder+" OR "+baseBullOrderCrossRailHeldSql+")":openOrder;
  const row = rows<{ held: number }>(sql,
    "SELECT CASE WHEN " + predicate + " THEN 1 ELSE 0 END AS held FROM bull_funded_orders WHERE order_id=?",
    orderId)[0];
  return row ? row.held === 1 : null;
}
