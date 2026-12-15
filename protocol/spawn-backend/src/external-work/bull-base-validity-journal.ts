import { Signature } from "ethers";
import { z } from "zod";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { idSchema } from "./contracts";
import { BullFundedOrderStore, type BullOrder } from "./bull-funded-order";
import { BullBaseBuyerWalletJournal } from "./bull-base-buyer-wallet";
import { BullBaseAttestationWalletJournal } from "./bull-base-attestation-reservation";
import { BullBaseSettlementWalletJournal } from "./bull-base-settlement-wallet";
import { BullBaseCreditWalletJournal } from "./bull-base-credit-wallet";
import {
  baseValidityTypedData, prepareBaseBullValidityCandidate, verifyBaseValidityAuthorization,
  type BaseBullPoolGuardObservation, type OriginalSignedBaseRequest,
} from "./bull-base-validity";

const slots = z.enum(["approve","fund","attest","settlement","claim"]);
export type BaseValiditySlot = z.infer<typeof slots>;
type Candidate = ReturnType<typeof prepareBaseBullValidityCandidate>;
type Window = {firstBlock:number;lastBlock:number};
const ref = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const digest = z.string().regex(/^0x[0-9a-f]{64}$/);
const scopeSchema = z.object({
  ownerId:idSchema, installationId:idSchema, hostId:idSchema, epoch:z.number().int().nonnegative().safe(),
  grantId:idSchema, enrollmentRef:ref, approvalRef:ref, requestId:ref,
  candidateDigest:ref, transactionHash:digest, typedDataDigest:digest,
  wallet:z.string().regex(/^0x[0-9a-f]{40}$/), expiresAtMs:z.number().int().positive().safe(),
}).strict();
export type BaseValidityScope = z.infer<typeof scopeSchema>;
export interface BaseValidityAuthorizationHost<Subject> {
  /** Independently authenticate the current owner/installation and exact
   * original wallet mandate AND explicit approval of this sidecar/window.
   * Return a trusted current Base build/head number, not a browser value.
   * No transaction, signature or provider call may be made by this resolver.
   * It must serialize current authority with any external dispatch operation.
   * This adapter never dispatches. Revocation lives outside wallet rollback. */
  resolve(subject:Subject, original:Readonly<OriginalSignedBaseRequest>,
    candidate:Readonly<Candidate>): {scope:BaseValidityScope;observedBlock:number}|null;
}
type Pin = {slot:BaseValiditySlot; window:Window; pool:BaseBullPoolGuardObservation|null;
  candidate:Candidate;scope:BaseValidityScope};
type Row = {order_id:string;slot:string;request_id:string;tx_hash:string;pin:string;pin_digest:string;
  claimed:number;signature:string|null;signature_digest:string|null};
function check(ok:unknown,code="BULL_BASE_VALIDITY_AUTHORITY_REQUIRED"):asserts ok {assert(ok,code,409);}
function ownResolutionField(obj:object,key:"scope"|"observedBlock"):unknown {
  let desc:PropertyDescriptor|undefined;
  try {desc=Object.getOwnPropertyDescriptor(obj,key);}
  catch {throw new DomainError("BULL_BASE_VALIDITY_AUTHORITY_REQUIRED",409);}
  check(desc&&desc.enumerable&&"value" in desc);
  return desc.value;
}
function isPlainObject(value:unknown):value is Record<string,unknown> {
  try {return value!==null&&typeof value==="object"&&!Array.isArray(value);}
  catch {return false;}
}
function parseOrderSlot(orderId:unknown,slot:unknown):{orderId:string;slot:BaseValiditySlot} {
  let parsedOrder:ReturnType<typeof idSchema.safeParse>;
  let parsedSlot:ReturnType<typeof slots.safeParse>;
  try {
    parsedOrder=idSchema.safeParse(orderId);
    parsedSlot=slots.safeParse(slot);
  } catch {throw new DomainError("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED",409);}
  check(parsedOrder.success&&parsedSlot.success,"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
  return {orderId:parsedOrder.data,slot:parsedSlot.data};
}
function snapshotWindow(window:unknown):Window {
  check(isPlainObject(window),"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
  let firstDesc:PropertyDescriptor|undefined,lastDesc:PropertyDescriptor|undefined;
  try {
    firstDesc=Object.getOwnPropertyDescriptor(window,"firstBlock");
    lastDesc=Object.getOwnPropertyDescriptor(window,"lastBlock");
  } catch {throw new DomainError("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED",409);}
  check(firstDesc&&firstDesc.enumerable&&"value" in firstDesc&&
    lastDesc&&lastDesc.enumerable&&"value" in lastDesc&&
    typeof firstDesc.value==="number"&&Number.isSafeInteger(firstDesc.value)&&firstDesc.value>=0&&
    typeof lastDesc.value==="number"&&Number.isSafeInteger(lastDesc.value)&&lastDesc.value>=0,
    "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
  return {firstBlock:firstDesc.value,lastBlock:lastDesc.value};
}
function snapshotPool(pool:unknown):BaseBullPoolGuardObservation|null {
  if(pool===undefined)return null;
  check(isPlainObject(pool),"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
  try {return JSON.parse(JSON.stringify(pool)) as BaseBullPoolGuardObservation;}
  catch {throw new DomainError("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED",409);}
}
function normalizeSignature(candidate:Candidate,raw:string) {
  verifyBaseValidityAuthorization(candidate.transaction_hash,candidate.sender,candidate.predicates,raw);
  return Signature.from(raw).serialized;
}

/** Trusted wallet-side retention only, sharing the existing wallet SQL store.
 * No raw transaction or signature export; no provider, broadcaster, fee
 * release, resubmission, renewal, or financial disposition method. */
export class BaseBullValidityJournal<Subject> {
  private orders: BullFundedOrderStore;
  private buyer: BullBaseBuyerWalletJournal;
  private attestation: BullBaseAttestationWalletJournal;
  private settlement: BullBaseSettlementWalletJournal;
  private credit: BullBaseCreditWalletJournal;
  constructor(private sql:SqlLike,private atomic:<T>(fn:()=>T)=>T,
    private authority:BaseValidityAuthorizationHost<Subject>,private now=Date.now) {
    this.orders=new BullFundedOrderStore(sql,atomic,now);
    this.buyer=new BullBaseBuyerWalletJournal(sql,atomic,this.orders,now);
    this.attestation=new BullBaseAttestationWalletJournal(sql,atomic,now);
    this.settlement=new BullBaseSettlementWalletJournal(sql,atomic,now);
    this.credit=new BullBaseCreditWalletJournal(sql,atomic,now);
    sql.exec("CREATE TABLE IF NOT EXISTS bull_base_validity_journal_v1 (order_id TEXT NOT NULL, slot TEXT NOT NULL, request_id TEXT UNIQUE NOT NULL, tx_hash TEXT UNIQUE NOT NULL, pin TEXT NOT NULL, pin_digest TEXT NOT NULL, claimed INTEGER NOT NULL DEFAULT 0 CHECK(claimed IN (0,1)), signature TEXT, signature_digest TEXT, PRIMARY KEY(order_id,slot))");
  }
  private original(orderId:string,slot:BaseValiditySlot) {
    idSchema.parse(orderId); slots.parse(slot);
    // Read through existing journal verifiers; only this private store may
    // fetch the matching signed bytes. No new transaction is constructed.
    const buyer=slot==="approve"||slot==="fund";
    const table=buyer?"bull_buyer_wallet_requests":slot==="attest"?"bull_attestation_wallet_requests":
      slot==="settlement"?"bull_settlement_wallet_requests":"bull_credit_wallet_requests";
    const original:OriginalSignedBaseRequest|null=buyer?this.buyer.read(orderId,slot):
      slot==="attest"?this.attestation.read(orderId):slot==="settlement"?this.settlement.read(orderId):this.credit.read(orderId);
    const raw=rows<{signed:string|null;tx_hash:string|null}>(this.sql,
      "SELECT signed,tx_hash FROM "+table+" WHERE order_id=?"+(buyer?" AND step=?":""),...(
        buyer?[orderId,slot]:[orderId]))[0];
    check(original&&raw?.signed&&raw.tx_hash&&original.transaction_hash===raw.tx_hash&&
      original.request.order_id===orderId,"BULL_SIGNED_ORIGINAL_REQUIRED");
    // Drop other journal fields (e.g. attestation receipt) from the authority port.
    return {entry:{request:original.request,transaction_hash:original.transaction_hash},raw:raw.signed};
  }
  private reconstruct(orderId:string,slot:BaseValiditySlot,window:Window,pool:BaseBullPoolGuardObservation|null) {
    const original=this.original(orderId,slot);
    return {entry:original.entry,candidate:prepareBaseBullValidityCandidate(original.entry,original.raw,window,pool??undefined)};
  }
  private read(orderId:string,slot:BaseValiditySlot) {
    const key=parseOrderSlot(orderId,slot);
    const row=rows<Row>(this.sql,"SELECT * FROM bull_base_validity_journal_v1 WHERE order_id=? AND slot=?",key.orderId,key.slot)[0];
    if(!row)return null;
    try {
      const pin=JSON.parse(row.pin) as Pin;
      const scope=scopeSchema.parse(pin.scope);
      const reconstructed=this.reconstruct(orderId,slot,pin.window,pin.pool);
      const c=reconstructed.candidate;
      if(pin.slot!==slot||row.order_id!==orderId||row.slot!==slot||hash(pin)!==row.pin_digest||
        hash(pin.candidate)!==hash(c)||hash(scope)!==hash(pin.scope)||row.request_id!==c.request_id||
        row.tx_hash!==c.transaction_hash||!this.scopeMatches(scope,c)||
        ![0,1].includes(row.claimed)||(row.signature===null)!==(row.signature_digest===null)||
        (row.signature!==null&&(row.claimed!==1||hash(row.signature)!==row.signature_digest||
          normalizeSignature(c,row.signature)!==row.signature)))throw Error();
      return {row,pin,entry:reconstructed.entry};
    } catch {throw new DomainError("BULL_BASE_VALIDITY_JOURNAL_CORRUPT",500);}
  }
  private scopeMatches(scope:BaseValidityScope,c:Candidate) {
    return scope.requestId===c.request_id&&scope.candidateDigest===c.candidate_digest&&
      scope.transactionHash===c.transaction_hash&&scope.typedDataDigest===c.typed_data_digest&&scope.wallet===c.sender;
  }
  private nowMs(code="BULL_BASE_VALIDITY_AUTHORITY_REQUIRED"):number {
    let now:unknown;
    try {
      check(typeof this.now==="function",code);
      now=this.now();
    } catch (error) {
      if(error instanceof DomainError)throw error;
      throw new DomainError(code,409);
    }
    check(typeof now==="number"&&Number.isSafeInteger(now)&&now>0,code);
    return now;
  }
  private currentOrder(orderId:string,slot:BaseValiditySlot,entry:OriginalSignedBaseRequest) {
    const order=this.orders.read(orderId),r=entry.request;
    check(order&&order.order_digest===r.order_digest&&hash(order.terms)===order.order_digest&&
      order.terms.max_gas_cost_wei===r.max_gas_cost_wei&&!order.terminal);
    const nowSec=Math.floor(this.nowMs()/1000);
    const before=nowSec<order.terms.expires_at_seconds;
    if("step" in r) {
      check(slot===r.step&&before&&nowSec<r.quote_expiry_seconds&&!order.lock&&
        !order.observed_settlement&&!order.deferred_credit&&
        (order.status==="funding_intent"||order.status==="funding_submitted")&&
        r.sender===order.terms.payer&&
        (r.step!=="fund"||order.funding_tx===entry.transaction_hash));
    }else{
      check(order.lock&&order.lock.agreement_id===r.agreement_id&&order.funding_tx===r.funding_transaction_hash);
      if(r.schema==="spawn.bull-base-attestation-wallet-request.v1"){
        check(slot==="attest"&&before&&order.status==="reviewed"&&!order.settlement_intent&&
          !order.observed_settlement&&!order.deferred_credit&&order.review?.decision==="accept"&&
          order.review.receipt_id===r.review_receipt_id&&hash(order.review)===r.review_digest&&
          order.review.arbiter===r.sender&&r.sender===order.terms.arbiter&&order.delivery&&
          hash(order.review.delivery)===hash(order.delivery));
      }else if(r.schema==="spawn.bull-base-settlement-wallet-request.v1"){
        check(slot==="settlement"&&order.status==="settlement_intent"&&!order.observed_settlement&&!order.deferred_credit&&
          order.settlement_intent?.transaction_hash===entry.transaction_hash&&order.settlement_intent.kind===r.kind&&
          order.settlement_intent.review_receipt_id===r.review_receipt_id);
        if(r.kind==="release")check(before&&order.review?.decision==="accept"&&
          order.review.receipt_id===r.review_receipt_id&&hash(order.review)===r.review_digest&&
          order.delivery&&hash(order.delivery)===hash(order.review.delivery)&&r.sender===order.terms.arbiter);
        else check(r.kind==="refund"&&nowSec>order.terms.expires_at_seconds&&r.sender===order.terms.payer);
      }else{
        check(slot==="claim"&&r.schema==="spawn.bull-base-credit-wallet-request.v1"&&
          order.status==="settlement_intent"&&order.settlement_check==="credit_unclaimed"&&
          order.deferred_credit&&hash(order.deferred_credit)===r.credit_digest&&
          order.deferred_credit.receipt.recipient===r.sender&&r.destination===r.sender&&
          order.deferred_credit.receipt.transaction_hash===r.settlement_transaction_hash);
      }
    }
    return order;
  }
  private ownerMatches(scope:BaseValidityScope,order:BullOrder,slot:BaseValiditySlot) {
    if(slot==="attest"||(slot==="settlement"&&order.settlement_intent?.kind==="release")) {
      return order.review?.owner_id===scope.ownerId&&scope.ownerId!==order.approvals.buyer.owner_id&&
        scope.ownerId!==order.approvals.seller.owner_id&&scope.installationId!==order.terms.buyer_installation&&
        scope.installationId!==order.terms.seller_installation;
    }
    const seller=slot==="claim"&&order.deferred_credit?.receipt.kind==="release";
    const role=seller?"seller":"buyer",approval=order.approvals[role];
    return scope.ownerId===approval.owner_id&&scope.installationId===approval.installation_id&&scope.wallet===approval.wallet;
  }
  private authorize(subject:Subject,orderId:string,slot:BaseValiditySlot,window:Window,pool:BaseBullPoolGuardObservation|null) {
    const original=this.reconstruct(orderId,slot,window,pool);
    const order=this.currentOrder(orderId,slot,original.entry);
    // The resolver receives copies; a reentrant update must not silently
    // authorize a new review or original. No authority writes in wallet tx.
    let resolved:{scope:BaseValidityScope;observedBlock:number}|null;
    try {
      resolved=this.authority.resolve(subject,JSON.parse(JSON.stringify(original.entry)),
        JSON.parse(JSON.stringify(original.candidate)));
    } catch {throw new DomainError("BULL_BASE_VALIDITY_AUTHORITY_REQUIRED",409);}
    check(resolved!==null&&typeof resolved==="object");
    const rawScope=ownResolutionField(resolved,"scope");
    const observedBlock=ownResolutionField(resolved,"observedBlock");
    const parsed=scopeSchema.safeParse(rawScope);
    check(parsed.success);
    const scope=parsed.data;
    check(typeof observedBlock==="number"&&Number.isSafeInteger(observedBlock)&&observedBlock>=0&&observedBlock<=window.lastBlock&&
      this.scopeMatches(scope,original.candidate)&&scope.expiresAtMs>this.nowMs()&&this.ownerMatches(scope,order,slot));
    return {scope,orderDigest:hash(order),entryDigest:hash(original.entry),candidate:original.candidate,observedBlock};
  }
  private fresh(orderId:string,slot:BaseValiditySlot,window:Window,pool:BaseBullPoolGuardObservation|null,
    auth:ReturnType<BaseBullValidityJournal<Subject>["authorize"]>) {
    const original=this.reconstruct(orderId,slot,window,pool);
    const order=this.currentOrder(orderId,slot,original.entry);
    check(hash(order)===auth.orderDigest&&hash(original.entry)===auth.entryDigest&&
      hash(original.candidate)===hash(auth.candidate)&&auth.scope.expiresAtMs>this.nowMs("BULL_BASE_VALIDITY_STALE")&&
      this.ownerMatches(auth.scope,order,slot),"BULL_BASE_VALIDITY_STALE");
  }
  private summary(saved:{row:Row;pin:Pin},observedBlock?:number) {
    if(observedBlock!==undefined) {
      check(typeof observedBlock==="number"&&Number.isSafeInteger(observedBlock)&&observedBlock>=0,
        "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    }
    const {row,pin}=saved,c=pin.candidate;
    const expired=pin.scope.expiresAtMs<=this.nowMs()||(observedBlock!==undefined&&observedBlock>pin.window.lastBlock);
    return {requestId:c.request_id,transactionHash:c.transaction_hash,candidateDigest:c.candidate_digest,
      typedDataDigest:c.typed_data_digest,firstBlock:pin.window.firstBlock,lastBlock:pin.window.lastBlock,
      state:expired?"expired_hold" as const:row.signature?"authorization_retained" as const:
        row.claimed?"authorization_claimed" as const:"reserved" as const,
      authorizationRetained:row.signature!==null,reservationDisposition:"retain" as const,submissionAuthorized:false as const};
  }
  /** Only a trusted verified pool observation may be supplied; never accept
   * caller-defined storage, predicate, window, grant or candidate bodies. */
  reserve(subject:Subject,orderId:string,slot:BaseValiditySlot,window:Window,pool?:BaseBullPoolGuardObservation) {
    const key=parseOrderSlot(orderId,slot);
    const fixedWindow=snapshotWindow(window),fixedPool=snapshotPool(pool);
    const auth=this.authorize(subject,key.orderId,key.slot,fixedWindow,fixedPool);
    return this.atomic(()=>{
      this.fresh(orderId,slot,fixedWindow,fixedPool,auth);
      const old=this.read(orderId,slot);
      const pin:Pin={slot,window:fixedWindow,pool:fixedPool,candidate:auth.candidate,scope:auth.scope};
      if(old){
        check(hash(old.pin)===hash(pin),"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
        return this.summary(old,auth.observedBlock);
      }
      check(!rows(this.sql,"SELECT 1 FROM bull_base_validity_journal_v1 WHERE request_id=? OR tx_hash=?",
        auth.candidate.request_id,auth.candidate.transaction_hash).length,"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
      this.sql.exec("INSERT INTO bull_base_validity_journal_v1(order_id,slot,request_id,tx_hash,pin,pin_digest) VALUES(?,?,?,?,?,?)",
        orderId,slot,auth.candidate.request_id,auth.candidate.transaction_hash,JSON.stringify(pin),hash(pin));
      return this.summary(this.read(orderId,slot)!,auth.observedBlock);
    });
  }
  private action(subject:Subject,orderId:string,slot:BaseValiditySlot) {
    const old=this.read(orderId,slot);
    check(old,"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    const auth=this.authorize(subject,orderId,slot,old.pin.window,old.pin.pool);
    check(hash(auth.scope)===hash(old.pin.scope)&&hash(auth.candidate)===hash(old.pin.candidate),
      "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    return {old,auth};
  }
  /** A one-time retained typed-data authorization claim. A lost response
   * is held; returning null never creates a replacement or extends a window.
   * Host must separately authorize an actual signing ceremony. */
  claimAuthorization(subject:Subject,orderId:string,slot:BaseValiditySlot) {
    const {old,auth}=this.action(subject,orderId,slot);
    return this.atomic(()=>{
      this.fresh(orderId,slot,old.pin.window,old.pin.pool,auth);
      const saved=this.read(orderId,slot);
      check(saved&&saved.row.pin_digest===old.row.pin_digest,"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
      if(saved.row.claimed)return null;
      this.sql.exec("UPDATE bull_base_validity_journal_v1 SET claimed=1 WHERE order_id=? AND slot=?",orderId,slot);
      return {requestId:saved.row.request_id,candidateDigest:saved.pin.candidate.candidate_digest,
        typedData:baseValidityTypedData(saved.row.tx_hash,saved.pin.candidate.predicates)};
    });
  }
  /** Trusted authenticated result relay only. Keep signature private, verify
   * exact signer and immutable predicate digest, and never expose a send port. */
  retainAuthorization(subject:Subject,orderId:string,slot:BaseValiditySlot,candidateDigest:string,signature:string) {
    const {old,auth}=this.action(subject,orderId,slot);
    check(old.pin.candidate.candidate_digest===candidateDigest,"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    const normalized=normalizeSignature(old.pin.candidate,signature);
    return this.atomic(()=>{
      this.fresh(orderId,slot,old.pin.window,old.pin.pool,auth);
      const saved=this.read(orderId,slot);
      check(saved&&saved.row.pin_digest===old.row.pin_digest&&saved.row.claimed===1,
        "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
      check(saved.row.signature===null||saved.row.signature===normalized,"BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
      if(saved.row.signature===null)this.sql.exec("UPDATE bull_base_validity_journal_v1 SET signature=?,signature_digest=? WHERE order_id=? AND slot=?",
        normalized,hash(normalized),orderId,slot);
      return this.summary(this.read(orderId,slot)!,auth.observedBlock);
    });
  }
  /** Operator-private readback, including expired or revoked reservations.
   * No authorization material or raw signed bytes is returned. Never use
   * status to infer no-effect or that the current grant is still active. */
  status(orderId:string,slot:BaseValiditySlot,observedBlock?:number) {
    if(observedBlock!==undefined) {
      check(typeof observedBlock==="number"&&Number.isSafeInteger(observedBlock)&&observedBlock>=0,
        "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    }
    const saved=this.read(orderId,slot);
    return saved?this.summary(saved,observedBlock):null;
  }
}
