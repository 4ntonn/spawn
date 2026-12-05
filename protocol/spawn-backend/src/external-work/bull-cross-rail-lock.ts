import { assert, rows, type SqlLike } from "../common";

/** No new ledger: these are the existing durable lock indexes. Both rails
 * MUST use the same host-wide database and synchronous transaction boundary
 * before joint admission is enabled. A standalone installation of either
 * rail keeps its existing behavior; absence of the other table is not
 * evidence that a separate host/database has no reservation. */
type Rail = "funded-order" | "x402";
const orderTable = "bull_funded_orders";
const x402Table = "bull_x402_nonce_journal";
const exists = (sql:SqlLike,name:string) =>
  rows(sql,"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",name).length===1;
const hash = /^0x[0-9a-f]{64}$/;
const agreement = /^[1-9][0-9]{0,77}$/;
type Lock = { fundingTx:string|null; agreementId:string|null };
function valid(lock:Lock){
  return (lock.fundingTx===null||hash.test(lock.fundingTx)) &&
    (lock.agreementId===null||(agreement.test(lock.agreementId)&&BigInt(lock.agreementId)<(1n<<256n)&&lock.fundingTx!==null));
}

/** Host-side check, not an authorization or proof of funding. Invoke inside
 * the existing journal transaction immediately before retaining an original
 * and before work/serving admission. Never release a retained lock on expiry,
 * verifier failure, revocation, refund or terminal settlement. */
export function requireBaseBullCrossRailExclusive(sql:SqlLike,rail:Rail,lock:Lock){
  const opposite=rail==="funded-order"?x402Table:orderTable;
  if(!exists(sql,opposite))return;
  assert(valid(lock),"BULL_CROSS_RAIL_LOCK_INDEX_INVALID",500);
  if(lock.fundingTx===null&&lock.agreementId===null)return;
  const query=rail==="funded-order"
    ?"SELECT 1 FROM bull_x402_nonce_journal WHERE funding_tx=? OR agreement_id=? LIMIT 1"
    :"SELECT 1 FROM bull_funded_orders WHERE chain='base' AND (funding_tx=? OR agreement_id=?) LIMIT 1";
  assert(!rows(sql,query,lock.fundingTx,lock.agreementId).length,"BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT",409);
}

/** When co-located, refuse a legacy order with a hidden/mismatched original
 * in its body versus its indexed columns. Do not rewrite an index or choose
 * a winning rail based on an index mismatch. */
export function requireBaseBullOrderLockIndex(sql:SqlLike,row:{
  order_id:string;chain:string;funding_tx:string|null;agreement_id:string|null;
},order:{terms?:{order_id?:unknown;chain?:unknown};funding_tx?:unknown;lock?:{agreement_id?:unknown}|null}){
  if(!exists(sql,x402Table))return;
  assert(order.terms?.order_id===row.order_id&&order.terms.chain===row.chain&&
    (order.funding_tx??null)===row.funding_tx&&(order.lock?.agreement_id??null)===row.agreement_id,
    "BULL_CROSS_RAIL_LOCK_INDEX_INVALID",500);
  if(row.chain==="base")requireBaseBullCrossRailExclusive(sql,"funded-order",{fundingTx:row.funding_tx,agreementId:row.agreement_id});
}

/** Presence is a necessary per-transaction guard, not the mount audit or
 * proof of native singleton routing. Fresh paid admission must never use the
 * standalone compatibility path when the opposite journal is absent. */
export function requireBaseBullCrossRailSharedStorage(sql:SqlLike){
  assert(exists(sql,orderTable)&&exists(sql,x402Table),"BULL_CROSS_RAIL_SHARED_STORAGE_REQUIRED",409);
}


// Static SQL shared by the quiesced mount audit and hot-path capacity
// accounting. These expressions use the canonical funded-order table;
// callers must first establish that the opposite journal is present.
// Explicit JSON/storage types prevent SQLite coercion from accepting a
// numeric agreement ID where the journal requires the exact text identity.
export const baseBullOrderIndexInvalidSql = `CASE WHEN json_valid(body)=0 THEN 1
      WHEN json_type(body,'$.terms') IS NOT 'object' THEN 1
      WHEN json_type(body,'$.terms.order_id') IS NOT 'text' THEN 1
      WHEN json_extract(body,'$.terms.order_id') IS NOT order_id THEN 1
      WHEN json_type(body,'$.terms.chain') IS NOT 'text' THEN 1
      WHEN json_extract(body,'$.terms.chain') IS NOT chain THEN 1
      WHEN COALESCE(json_type(body,'$.funding_tx'),'null') NOT IN ('null','text') THEN 1
      WHEN typeof(funding_tx) NOT IN ('null','text') THEN 1
      WHEN json_extract(body,'$.funding_tx') IS NOT funding_tx THEN 1
      WHEN COALESCE(json_type(body,'$.lock.agreement_id'),'null') NOT IN ('null','text') THEN 1
      WHEN typeof(agreement_id) NOT IN ('null','text') THEN 1
      WHEN json_extract(body,'$.lock.agreement_id') IS NOT agreement_id THEN 1
      WHEN chain='base' AND funding_tx IS NOT NULL AND
        (length(funding_tx)<>66 OR substr(funding_tx,1,2)<>'0x' OR substr(funding_tx,3) GLOB '*[^0-9a-f]*') THEN 1
      WHEN chain='base' AND agreement_id IS NOT NULL AND
        (funding_tx IS NULL OR length(agreement_id) NOT BETWEEN 1 AND 78 OR substr(agreement_id,1,1)='0' OR
          agreement_id GLOB '*[^0-9]*' OR (length(agreement_id)=78 AND agreement_id>'115792089237316195423570985008687907853269984665640564039457584007913129639935')) THEN 1
      ELSE 0 END=1`;
export const baseBullOrderCollisionSql = `(chain='base' AND
    (EXISTS(SELECT 1 FROM bull_x402_nonce_journal x WHERE x.funding_tx=bull_funded_orders.funding_tx) OR
     EXISTS(SELECT 1 FROM bull_x402_nonce_journal x WHERE x.agreement_id=bull_funded_orders.agreement_id)))`;
export const baseBullOrderCrossRailHeldSql = `(${baseBullOrderIndexInvalidSql} OR ${baseBullOrderCollisionSql})`;

export function hasBaseBullX402Journal(sql:SqlLike){
  return exists(sql,x402Table);
}

// The offer is immutable through the canonical journal API. This is a
// seller-scope index, not an independent owner/authorization proof. A
// quiesced mount must separately validate every retained offer digest and
// all writer routes. Malformed or absent seller scope fails closed.
export const baseBullX402SellerScopeSql = `CASE WHEN json_valid(offer)=0 THEN NULL
    WHEN json_type(offer,'$.seller_installation') IS NOT 'text' THEN NULL
    WHEN length(json_extract(offer,'$.seller_installation')) NOT BETWEEN 1 AND 128 THEN NULL
    WHEN json_extract(offer,'$.seller_installation') GLOB '*[^A-Za-z0-9_-]*' THEN NULL
    ELSE json_extract(offer,'$.seller_installation') END`;

export function indexBaseBullX402Capacity(sql:SqlLike){
  sql.exec("CREATE INDEX IF NOT EXISTS bull_x402_slots_by_seller ON bull_x402_nonce_journal(("+baseBullX402SellerScopeSql+"))");
}

/** Explicit offline mount audit. Run under quiesced writes in the intended
 * singleton SQL authority before activating BOTH rails. This is a full index
 * integrity scan (no caller data, no automatic backfill or cleanup). It returns
 * no order/owner/payment identifiers. Use normal indexed checks per request.
 * The caller must separately validate the native overlay/migration and actual
 * single-database routing; a successful audit does not prove distributed
 * exclusion or permission to execute/serve. */
export function requireBaseBullCrossRailMount(sql:SqlLike){
  requireBaseBullCrossRailSharedStorage(sql);
  // Scan indexed columns and body in SQL. CASE protects JSON operations on
  // malformed historical rows; NULL-safe IS NOT detects missing/moved pins.
  const bad=rows(sql,`SELECT 1 FROM bull_funded_orders WHERE ${baseBullOrderIndexInvalidSql} LIMIT 1`);
  const badX=rows(sql,`SELECT 1 FROM bull_x402_nonce_journal WHERE
    ((funding_tx IS NULL)<>(agreement_id IS NULL)) OR
    ((funding_tx IS NULL)<>(reservation_id IS NULL)) OR
    ((funding_tx IS NULL)<>(reserved_at_seconds IS NULL)) OR
    (funding_tx IS NOT NULL AND
      (length(funding_tx)<>66 OR substr(funding_tx,1,2)<>'0x' OR substr(funding_tx,3) GLOB '*[^0-9a-f]*')) OR
    (agreement_id IS NOT NULL AND (length(agreement_id) NOT BETWEEN 1 AND 78 OR substr(agreement_id,1,1)='0' OR
      agreement_id GLOB '*[^0-9]*' OR (length(agreement_id)=78 AND agreement_id>'115792089237316195423570985008687907853269984665640564039457584007913129639935'))) LIMIT 1`);
  assert(!bad.length&&!badX.length,"BULL_CROSS_RAIL_LOCK_INDEX_INVALID",500);
  const collision=rows(sql,`SELECT 1 FROM bull_funded_orders WHERE ${baseBullOrderCollisionSql} LIMIT 1`);
  assert(!collision.length,"BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT",409);
  return {sharedStorage:true as const,indexAudit:"passed" as const,authorizedToSpend:false as const,authorizedToServe:false as const};
}
