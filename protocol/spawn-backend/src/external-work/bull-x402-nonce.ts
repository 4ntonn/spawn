import { z } from "zod";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { bullHireChains } from "./bull-hire";
import {indexBaseBullX402Capacity, requireBaseBullCrossRailExclusive, requireBaseBullCrossRailSharedStorage, requireBaseBullCrossRailMount} from "./bull-cross-rail-lock";
import { activeBullSharedSlots } from "./bull-provider-capacity";

// Host-side, durable x402 service nonce fence. This is not a wallet nonce,
// general funded-order ledger, HTTP handler, or a facilitator verifier.
// Source: https://www.bull.family/llms.txt (x402), /api/x402/supported,
// /api/v1/recipes?id=dispute-window-x402. Only the reviewed Base/USDC
// scheme is in scope. A facilitator validity response cannot authorize work.
const base = bullHireChains.base;
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const evmHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).toLowerCase();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).toLowerCase();
const nonce = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const identity = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
// Zod runs this refine even after the regex failed; never hand BigInt non-digits.
const uintText = /^[1-9][0-9]{0,77}$/;
const uint = z.string().regex(uintText).refine(v => uintText.test(v) && BigInt(v) < 1n << 256n);
const seconds = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const maxWindow = 604800;
const requirementsSchema = z.object({
  scheme: z.literal("bull-agreement"),
  network: z.literal("eip155:8453"),
  asset: address.refine(a => a === base.token),
  amount: uint,
  payTo: address,
  maxTimeoutSeconds: seconds,
  extra: z.object({
    nonce, arbiter: address,
    windowSeconds: seconds.max(maxWindow),
    maxWindowSeconds: seconds.max(maxWindow),
    // Public opaque resource commitment only. No private input bytes.
    resource: digest,
  }).strict(),
}).strict();
const offerSchema = z.object({
  request_id: identity,
  buyer_installation: identity,
  seller_installation: identity,
  payer: address,
  service_revision: digest,
  request_digest: digest,
  issued_at_seconds: seconds,
  expires_at_seconds: seconds,
  requirements: requirementsSchema,
}).strict();
const candidateSchema = z.object({
  agreement_id: uint,
  funding_transaction_hash: evmHash,
}).strict();
// This is a HOST-QUALIFIED proof reference, not an x402 client payload or
// the existing read-only chain observation. The host must independently
// validate the referenced source, canonical lock/plan, service permission,
// fee/authority disposition and singleton mount before returning this shape.
const qualifiedAdmissionSchema = z.object({
  schema:z.literal("spawn.bull-x402-qualified-admission.v1"),
  offer_digest:digest, reservation_id:digest, agreement_id:uint,
  funding_transaction_hash:evmHash,
  approved_plan_digest:digest, lock_observation_digest:digest,
  commitment_evidence_digest:digest, chain_qualification_digest:digest,
  service_scope_evidence_digest:digest, fee_authority_digest:digest,
  mount_audit_digest:digest, verified_at_seconds:seconds, valid_until_seconds:seconds,
  window_ends_at_seconds:seconds, agreement_expires_at_seconds:seconds,
}).strict();
const admissionBodySchema=z.object({
  schema:z.literal("spawn.bull-x402-consumption.v1"),job_id:identity,
  consumed_at_seconds:seconds,proof:qualifiedAdmissionSchema,
}).strict();
const admissionSchema=admissionBodySchema.extend({admission_digest:digest}).strict();
type QualifiedAdmission=z.infer<typeof qualifiedAdmissionSchema>;
type Admission=z.infer<typeof admissionSchema>;
export type BullX402QualifiedAdmissionProof=z.input<typeof qualifiedAdmissionSchema>;
type Offer = z.infer<typeof offerSchema>;
type Candidate = z.infer<typeof candidateSchema>;
export type BullX402Offer = z.input<typeof offerSchema>;
export type BullX402Candidate = z.input<typeof candidateSchema>;
type Stored = {
  offer: Offer;
  offer_digest: string;
  candidate: Candidate | null;
  reservation_id: string | null;
  reserved_at_seconds: number | null;
  admission?: Admission;
};
type Bound = Stored & {candidate:Candidate; reservation_id:string; reserved_at_seconds:number};
type Row = {
  nonce: string; request_id: string; offer_digest: string; offer: string;
  agreement_id: string | null; funding_tx: string | null;
  reservation_id: string | null; reserved_at_seconds: number | null;
  admission: string | null;
  seller_installation: string | null;
};
type Tx = <T>(fn: () => T) => T;
type Authority = {
  // A synchronous trusted host recheck, NOT a caller supplied "approved" flag.
  allows(offer: Readonly<Offer>, candidate: Readonly<Candidate> | null): boolean;
};
/** Only the trusted host may implement these ports. admits is a synchronous
 * current-authorization/capacity/proof recheck in the shared transaction,
 * not an applicant's approval boolean. A proof digest is not evidence by itself. */
export type BullX402AdmissionAuthority = Authority & {
  admits(offer:Readonly<Offer>,candidate:Readonly<Candidate>,proof:Readonly<QualifiedAdmission>):boolean;
};
function check(ok: unknown, code = "BULL_X402_REPLAY_MISMATCH"): asserts ok {
  assert(ok, code, 409);
}
function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const p = schema.safeParse(input);
  check(p.success, "BULL_X402_INVALID_INPUT");
  return p.data;
}
function exactOffer(input: unknown) {
  const offer = parse(offerSchema,input);
  const rq = offer.requirements;
  check(offer.buyer_installation !== offer.seller_installation &&
    new Set([offer.payer, rq.payTo, rq.extra.arbiter]).size === 3 &&
    [offer.payer, rq.payTo, rq.extra.arbiter].every(a => a !== "0x" + "0".repeat(40) &&
      a !== base.agreement && a !== base.token) &&
    rq.extra.windowSeconds <= rq.extra.maxWindowSeconds &&
    offer.expires_at_seconds > offer.issued_at_seconds &&
    offer.expires_at_seconds - offer.issued_at_seconds <= rq.maxTimeoutSeconds,
    "BULL_X402_INVALID_INPUT");
  return offer;
}
const offerHash = (offer: Offer) => hash({schema:"spawn.bull-x402-offer.v1",offer});
const reservationHash = (offer_digest: string, candidate: Candidate) =>
  hash({schema:"spawn.bull-x402-reservation.v1",offer_digest,candidate,
    chain_id:base.id,contract:base.agreement});
function frozenOffer(offer: Offer): Readonly<Offer> {
  const copy = structuredClone(offer);
  Object.freeze(copy.requirements.extra);
  Object.freeze(copy.requirements);
  return Object.freeze(copy);
}
function authorized(auth: Authority, offer: Offer, candidate: Candidate | null) {
  check(auth.allows(frozenOffer(offer), candidate && Object.freeze({...candidate})) === true,
    "BULL_X402_HOST_AUTHORITY_REQUIRED");
}
function originalJobId(original:Bound) {
  return "bull_x402_"+hash({schema:"spawn.bull-x402-job.v1",offer_digest:original.offer_digest,
    reservation_id:original.reservation_id,request_digest:original.offer.request_digest}).slice(7);
}
function originalView(original:Bound) {
  return Object.freeze({
    offer:frozenOffer(original.offer),offer_digest:original.offer_digest,
    candidate:Object.freeze({...original.candidate}),reservation_id:original.reservation_id,
    reserved_at_seconds:original.reserved_at_seconds,
  });
}
function checkAdmissionProof(original:Bound,proof:QualifiedAdmission,at:number) {
  check(proof.offer_digest===original.offer_digest && proof.reservation_id===original.reservation_id &&
    proof.agreement_id===original.candidate.agreement_id &&
    proof.funding_transaction_hash===original.candidate.funding_transaction_hash,
    "BULL_X402_ORIGINAL_ADMISSION_REQUIRED");
  // The offer deadline and qualified work deadline are separate from the
  // historical lock's expiry. Expired evidence cannot authorize fresh work.
  check(proof.verified_at_seconds>=original.reserved_at_seconds &&
    proof.verified_at_seconds<=at && at<proof.valid_until_seconds &&
    proof.valid_until_seconds<=original.offer.expires_at_seconds &&
    proof.valid_until_seconds<=proof.window_ends_at_seconds &&
    proof.window_ends_at_seconds<proof.agreement_expires_at_seconds,
    "BULL_X402_ADMISSION_EXPIRED");
}
function checkConsumed(original:Bound,admission:Admission) {
  const {admission_digest,...body}=admission;
  check(admission_digest===hash(body) && admission.job_id===originalJobId(original),
    "BULL_X402_ADMISSION_CORRUPT");
  checkAdmissionProof(original,admission.proof,admission.consumed_at_seconds);
}
function output(saved: Stored, replay: boolean) {
  return {
    ...structuredClone(saved),
    status: saved.admission ? "original_consumed" as const :
      saved.candidate ? "original_candidate_held" as const : "offer_issued" as const,
    replay,
    independent_lock_verification_required: true as const,
    funding_verified: false as const,
    settlement_verified: false as const,
    authorized_to_serve: false as const,
    authorized_to_spend: false as const,
  };
}

/**
 * Use a single durable host-wide SQLite authority, not a per-worker nonce map.
 * The host resolves and authorizes the exact offer and candidate before
 * calling reserve. Commit the candidate before any awaited payment verification
 * or work dispatch; later retries recover only that original candidate.
 * Unknown or rejected verification never deletes/recycles a nonce, request,
 * agreement, or funding transaction. No cleanup/release or direct serving API.
 * Admission consumes the original once and reserves one job in the SAME
 * host SQL transaction. The queue/dispatch authority is not implemented here.
 * Separate actual chain evidence and native idempotent delivery are required.
 */
export class BullX402NonceJournal {
  constructor(private sql: SqlLike, private tx: Tx, private now = Date.now) {
    this.tx(()=>{
      sql.exec(`CREATE TABLE IF NOT EXISTS bull_x402_nonce_journal(
      nonce TEXT PRIMARY KEY NOT NULL,
      request_id TEXT UNIQUE NOT NULL,
      offer_digest TEXT UNIQUE NOT NULL,
      offer TEXT NOT NULL,
      agreement_id TEXT UNIQUE,
      funding_tx TEXT UNIQUE,
      reservation_id TEXT UNIQUE,
      reserved_at_seconds INTEGER,
      admission TEXT,
      seller_installation TEXT,
      CHECK ((agreement_id IS NULL AND funding_tx IS NULL AND reservation_id IS NULL AND reserved_at_seconds IS NULL)
        OR (agreement_id IS NOT NULL AND funding_tx IS NOT NULL AND reservation_id IS NOT NULL AND reserved_at_seconds IS NOT NULL))
    )`);
      // One monotonic receipt on the original row; existing indexes, offers
      // and reservations are unchanged. No migration/backfill of authorization.
      const columns=rows<{name:string}>(sql,"PRAGMA table_info(bull_x402_nonce_journal)");
      if(!columns.some(c=>c.name==="admission"))
        sql.exec("ALTER TABLE bull_x402_nonce_journal ADD COLUMN admission TEXT");
      if(!columns.some(c=>c.name==="seller_installation"))
        sql.exec("ALTER TABLE bull_x402_nonce_journal ADD COLUMN seller_installation TEXT");
      indexBaseBullX402Capacity(sql);
    });
  }
  private time() { return parse(seconds, Math.floor(this.now()/1000)); }
  private saved(n: string): Stored | null {
    const row = rows<Row>(this.sql, "SELECT * FROM bull_x402_nonce_journal WHERE nonce=?", n)[0];
    if (!row) return null;
    try {
      const offer = exactOffer(JSON.parse(row.offer));
      check(offer.requirements.extra.nonce === n && row.nonce === n &&
        offer.request_id === row.request_id && offerHash(offer) === row.offer_digest &&
        (row.seller_installation===null || row.seller_installation===offer.seller_installation));
      const unbound = row.agreement_id === null && row.funding_tx === null &&
        row.reservation_id === null && row.reserved_at_seconds === null;
      if (unbound) {
        check(row.admission===null,"BULL_X402_ADMISSION_CORRUPT");
        return {offer,offer_digest:row.offer_digest,candidate:null,
          reservation_id:null,reserved_at_seconds:null};
      }
      const candidate = parse(candidateSchema, {agreement_id:row.agreement_id,
        funding_transaction_hash:row.funding_tx});
      const time = parse(seconds,row.reserved_at_seconds);
      check(row.funding_tx === candidate.funding_transaction_hash &&
        time >= offer.issued_at_seconds && time < offer.expires_at_seconds &&
        reservationHash(row.offer_digest,candidate) === row.reservation_id);
      const original:Bound={offer,offer_digest:row.offer_digest,candidate,
        reservation_id:row.reservation_id!,reserved_at_seconds:time};
      if(row.admission!==null){
        const admission=parse(admissionSchema,JSON.parse(row.admission));
        checkConsumed(original,admission);
        original.admission=admission;
      }
      return original;
    } catch { throw new DomainError("BULL_X402_JOURNAL_CORRUPT",500); }
  }
  /** Quiesced operator mount only, not an online reconciliation or a
   * permission grant. Verify EVERY canonical original/receipt before
   * deriving any missing scope. A single invalid row or collision rolls
   * back all changes. No original identity or financial state is changed.
   */
  auditCapacityScopes(){
    return this.tx(()=>{
      requireBaseBullCrossRailMount(this.sql);
      let after:string|null=null,verified=0,indexed=0;
      for(;;){
        const page: {nonce:string;seller_installation:string|null}[] = after===null
          ? rows(this.sql,"SELECT nonce,seller_installation FROM bull_x402_nonce_journal ORDER BY nonce LIMIT 128")
          : rows(this.sql,"SELECT nonce,seller_installation FROM bull_x402_nonce_journal WHERE nonce>? ORDER BY nonce LIMIT 128",after);
        for(const row of page){
          const saved=this.saved(row.nonce);
          check(saved,"BULL_X402_JOURNAL_CORRUPT");
          if(row.seller_installation===null){
            this.sql.exec("UPDATE bull_x402_nonce_journal SET seller_installation=? WHERE nonce=? AND offer_digest=? AND seller_installation IS NULL",
              saved.offer.seller_installation,row.nonce,saved.offer_digest);
            const scoped=rows<{seller_installation:string|null}>(this.sql,
              "SELECT seller_installation FROM bull_x402_nonce_journal WHERE nonce=?",row.nonce)[0];
            check(scoped?.seller_installation===saved.offer.seller_installation&&this.saved(row.nonce),
              "BULL_X402_JOURNAL_CORRUPT");
            indexed++;
          }
          verified++;
          check(Number.isSafeInteger(verified),"BULL_X402_JOURNAL_CORRUPT");
        }
        if(page.length<128)break;
        after=page[page.length-1].nonce;
      }
      return {verified,indexed,authorizedToSpend:false as const,authorizedToServe:false as const};
    });
  }

  issue(input: BullX402Offer, auth: Authority) {
    return this.issueOriginal(input,auth,null);
  }

  /** Shared native host must use this variant for fresh offer issue.
   * maxOpen comes from current authorized service publication, never a
   * client-selected limit. Capacity is checked on this exact journal's SQL
   * transaction before insertion. Exact authorized replay is historical
   * and does not consume another slot, even if the limit is now exhausted.
   */
  issueWithinCapacity(input:BullX402Offer,auth:Authority,maxOpen:number){
    check(Number.isSafeInteger(maxOpen)&&maxOpen>0,"BULL_PROVIDER_CAPACITY_UNVERIFIED");
    return this.issueOriginal(input,auth,maxOpen);
  }

  private issueOriginal(input: BullX402Offer, auth: Authority, maxOpen:number|null) {
    const offer = exactOffer(input), h = offerHash(offer), n = offer.requirements.extra.nonce;
    return this.tx(() => {
      if(maxOpen!==null)requireBaseBullCrossRailSharedStorage(this.sql);
      authorized(auth,offer,null);
      const old = this.saved(n);
      if (old) {
        check(old.offer_digest === h,"BULL_X402_ORIGINAL_OFFER_REQUIRED");
        authorized(auth,old.offer,old.candidate);
        if(old.candidate)requireBaseBullCrossRailExclusive(this.sql,"x402",{fundingTx:old.candidate.funding_transaction_hash,agreementId:old.candidate.agreement_id});
        // Return history, not a fresh 402 response or authority to serve.
        return output(old,true);
      }
      const time = this.time();
      check(time >= offer.issued_at_seconds && time < offer.expires_at_seconds,
        "BULL_X402_OFFER_EXPIRED");
      check(!rows(this.sql,"SELECT 1 FROM bull_x402_nonce_journal WHERE request_id=?",offer.request_id).length,
        "BULL_X402_REQUEST_ALREADY_ISSUED");
      if(maxOpen!==null)check(activeBullSharedSlots(this.sql,offer.seller_installation)<maxOpen,"BULL_PROVIDER_AT_CAPACITY");
      this.sql.exec("INSERT INTO bull_x402_nonce_journal(nonce,request_id,offer_digest,offer,seller_installation) VALUES(?,?,?,?,?)",
        n,offer.request_id,h,JSON.stringify(offer),offer.seller_installation);
      return output(this.saved(n)!,false);
    });
  }
  reserve(input: { nonce: string; offer_digest: string; candidate: BullX402Candidate }, auth: Authority) {
    const n = parse(nonce,input.nonce), h = parse(digest,input.offer_digest), candidate = parse(candidateSchema,input.candidate);
    return this.tx(() => {
      const old = this.saved(n);
      check(old && old.offer_digest === h,"BULL_X402_ORIGINAL_OFFER_REQUIRED");
      authorized(auth,old.offer,candidate);
      requireBaseBullCrossRailExclusive(this.sql,"x402",{fundingTx:candidate.funding_transaction_hash,agreementId:candidate.agreement_id});
      if (old.candidate) {
        check(old.reservation_id === reservationHash(h,candidate),"BULL_X402_ORIGINAL_CANDIDATE_REQUIRED");
        return output(old,true);
      }
      const time = this.time();
      check(time >= old.offer.issued_at_seconds && time < old.offer.expires_at_seconds,
        "BULL_X402_OFFER_EXPIRED");
      check(!rows(this.sql,"SELECT 1 FROM bull_x402_nonce_journal WHERE agreement_id=? OR funding_tx=?",
        candidate.agreement_id,candidate.funding_transaction_hash).length,
        "BULL_X402_PAYMENT_ALREADY_BOUND");
      const id = reservationHash(h,candidate);
      // No await between original read, authority check and atomic write.
      this.sql.exec(`UPDATE bull_x402_nonce_journal
        SET agreement_id=?,funding_tx=?,reservation_id=?,reserved_at_seconds=?
        WHERE nonce=? AND offer_digest=? AND reservation_id IS NULL`,
        candidate.agreement_id,candidate.funding_transaction_hash,id,time,n,h);
      const current = this.saved(n);
      check(current?.reservation_id === id,"BULL_X402_ORIGINAL_CANDIDATE_REQUIRED");
      return output(current,false);
    });
  }
  private admissionOriginal(n:string,auth:Authority):Bound {
    requireBaseBullCrossRailSharedStorage(this.sql);
    const saved=this.saved(n);
    check(saved?.candidate && saved.reservation_id && saved.reserved_at_seconds,
      "BULL_X402_ORIGINAL_CANDIDATE_REQUIRED");
    authorized(auth,saved.offer,saved.candidate);
    requireBaseBullCrossRailExclusive(this.sql,"x402",{fundingTx:saved.candidate.funding_transaction_hash,
      agreementId:saved.candidate.agreement_id});
    return saved as Bound;
  }

  /** Host-only equivalent of the funded-order admission transaction.
   * verify must use independently qualified sources, not facilitator validity
   * or the current observation-only verifier. The host MUST execute enqueue
   * synchronously against the same transaction/SQL authority, using its
   * existing idempotent job journal. No provider I/O or external dispatch
   * inside enqueue. A result (even a fresh consumption) is never serve/spend
   * permission. Native mount and actual evidence remain separate gates.
   */
  async admitWork(value:string,auth:BullX402AdmissionAuthority,
    verify:(original:ReturnType<typeof originalView>)=>Promise<unknown>,
    enqueue:(jobId:string,original:ReturnType<typeof originalView>,proof:Readonly<QualifiedAdmission>)=>string,
  ) {
    const n=parse(nonce,value);
    const first=this.tx(()=>this.admissionOriginal(n,auth));
    if(first.admission)return output(first,true);
    check(this.time()<first.offer.expires_at_seconds,"BULL_X402_ADMISSION_EXPIRED");
    const raw=await verify(originalView(first));
    return this.tx(()=>{
      const original=this.admissionOriginal(n,auth);
      check(original.offer_digest===first.offer_digest &&
        original.reservation_id===first.reservation_id &&
        hash(original.candidate)===hash(first.candidate),
        "BULL_X402_ORIGINAL_ADMISSION_REQUIRED");
      // A concurrent successful consumer owns the original. Return history,
      // not a second queue action or new serving authorization.
      if(original.admission)return output(original,true);
      const proof=parse(qualifiedAdmissionSchema,raw);
      const at=this.time();
      checkAdmissionProof(original,proof,at);
      const view=originalView(original);
      const immutable=Object.freeze({...proof});
      check(auth.admits(view.offer,view.candidate,immutable)===true,
        "BULL_X402_ADMISSION_AUTHORITY_REQUIRED");
      const body={schema:"spawn.bull-x402-consumption.v1" as const,
        job_id:originalJobId(original),consumed_at_seconds:at,proof};
      const admission={...body,admission_digest:hash(body)};
      // Persist before the synchronous job reservation. Either both commit or
      // neither does; a thrown/wrong job ID rolls back the original consumption.
      this.sql.exec(`UPDATE bull_x402_nonce_journal SET admission=?
        WHERE nonce=? AND offer_digest=? AND reservation_id=? AND admission IS NULL`,
        JSON.stringify(admission),n,original.offer_digest,original.reservation_id);
      const pinned=this.admissionOriginal(n,auth);
      check(pinned.admission?.admission_digest===admission.admission_digest,
        "BULL_X402_ORIGINAL_ADMISSION_REQUIRED");
      check(enqueue(body.job_id,view,immutable)===body.job_id,"BULL_X402_ORIGINAL_JOB_REQUIRED");
      const committed=this.admissionOriginal(n,auth);
      check(committed.admission?.admission_digest===admission.admission_digest,
        "BULL_X402_ORIGINAL_ADMISSION_REQUIRED");
      return output(committed,false);
    });
  }

  read(value: string, auth: Authority) {
    return this.tx(() => {
      const old = this.saved(parse(nonce,value));
      if (!old) return null;
      authorized(auth,old.offer,old.candidate);
      if(old.candidate)requireBaseBullCrossRailExclusive(this.sql,"x402",{fundingTx:old.candidate.funding_transaction_hash,agreementId:old.candidate.agreement_id});
      return output(old,true);
    });
  }
}
