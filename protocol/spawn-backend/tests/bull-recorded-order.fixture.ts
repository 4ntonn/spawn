import { hash, type SqlLike } from "../src/common";
import type { BullFundedTerms, BullOrder } from "../src/external-work/bull-funded-order";

/** Seed the journal in the format used by the recorded orders' original writer.
 * Reading this row exercises recovery independently of fresh order admission. */
export function seedRecordedBullOrder(
  sql: SqlLike,
  terms: BullFundedTerms,
  approvals: BullOrder["approvals"],
): BullOrder {
  const order: BullOrder = {
    terms,
    order_digest: hash(terms),
    approvals,
    status: "funding_intent",
    job_id: null,
    funding_tx: null,
    lock: null,
    delivery: null,
    review: null,
    settlement_intent: null,
    deferred_credit: null,
    terminal: null,
    settlement_check: null,
  };
  sql.exec(
    "INSERT INTO bull_funded_orders(order_id,chain,body) VALUES(?,?,?)",
    terms.order_id,
    terms.chain,
    JSON.stringify(order),
  );
  return order;
}
