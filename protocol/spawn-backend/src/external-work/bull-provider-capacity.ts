import { rows, type SqlLike } from "../common";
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
  return rows<{ count: number }>(
    sql,
    "SELECT count(*) AS count FROM bull_funded_orders WHERE " +
      sellerKey +
      "=? AND " +
      openOrder,
    seller,
  )[0].count;
}

export function bullOrderCapacityHeld(sql: SqlLike, orderId: string): boolean | null {
  const row = rows<{ held: number }>(sql,
    "SELECT CASE WHEN " + openOrder + " THEN 1 ELSE 0 END AS held FROM bull_funded_orders WHERE order_id=?",
    orderId)[0];
  return row ? row.held === 1 : null;
}
