import { DomainError, hash, rows, type SqlLike } from "../common";
import {indexBaseBullX402Capacity, requireBaseBullCrossRailExclusive, requireBaseBullCrossRailSharedStorage, requireBaseBullCrossRailMount} from "./bull-cross-rail-lock";
import { activeBullSharedSlots } from "./bull-provider-capacity";
import {
  digest, nonce, seconds, candidateSchema, qualifiedAdmissionSchema,
  check, parse, exactOffer, offerHash, reservationHash, authorized,
  originalJobId, originalView, checkAdmissionProof, output,
  decodeBullX402Original, dispositionOriginalView, dispositionClaimPinSchema,
  dispositionProofSchema, dispositionQualificationSchema, checkDisposition, checkDispositionClaim, freezeEvidence,
  type Row, type Stored, type Bound, type Tx, type Authority, type QualifiedAdmission,
  type BullX402Offer, type BullX402Candidate, type BullX402DispositionAuthority, type BullX402DispositionClaimPin,
} from "./bull-x402-retained";
export type { BullX402Offer, BullX402Candidate, BullX402AdmissionAuthority, BullX402QualifiedAdmissionProof,
  BullX402DispositionAuthority, BullX402DispositionClaimPin, BullX402DispositionProof, BullX402DispositionQualification } from "./bull-x402-retained";
import type { BullX402AdmissionAuthority } from "./bull-x402-retained";

function readAuthorityMethod(auth: unknown, key: string, code: string): (...args: unknown[]) => unknown {
  check(auth !== null && typeof auth === "object", code);
  let fn: unknown;
  try {
    fn = (auth as Record<string, unknown>)[key];
  } catch {
    check(false, code);
  }
  check(typeof fn === "function", code);
  return fn as (...args: unknown[]) => unknown;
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
      disposition TEXT,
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
      if(!columns.some(c=>c.name==="disposition"))
        sql.exec("ALTER TABLE bull_x402_nonce_journal ADD COLUMN disposition TEXT");
      indexBaseBullX402Capacity(sql);
    });
  }
  private time() {
    let ms: unknown;
    try {
      ms = this.now();
    } catch {
      check(false, "BULL_X402_INVALID_INPUT");
    }
    check(typeof ms === "number" && Number.isFinite(ms), "BULL_X402_INVALID_INPUT");
    return parse(seconds, Math.floor(ms / 1000));
  }
  private saved(n: string): Stored | null {
    const row=rows<Row>(this.sql,"SELECT * FROM bull_x402_nonce_journal WHERE nonce=?",n)[0];
    return row?decodeBullX402Original(row,n):null;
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
    check(input !== null && typeof input === "object" && !Array.isArray(input), "BULL_X402_INVALID_INPUT");
    let ownKeys: (string | symbol)[];
    try {
      ownKeys = Reflect.ownKeys(input);
    } catch {
      check(false, "BULL_X402_INVALID_INPUT");
    }
    const allowed = new Set<string | symbol>(["nonce", "offer_digest", "candidate"]);
    for (const key of ownKeys) {
      check(allowed.has(key), "BULL_X402_INVALID_INPUT");
    }
    const snap: Record<string, unknown> = {};
    for (const field of ["nonce", "offer_digest", "candidate"] as const) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(input, field);
      } catch {
        check(false, "BULL_X402_INVALID_INPUT");
      }
      check(desc !== undefined && desc.enumerable === true && "value" in desc, "BULL_X402_INVALID_INPUT");
      snap[field] = desc.value;
    }
    const n = parse(nonce, snap.nonce), h = parse(digest, snap.offer_digest), candidate = parse(candidateSchema, snap.candidate);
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
    readAuthorityMethod(auth, "admits", "BULL_X402_ADMISSION_AUTHORITY_REQUIRED");
    check(typeof verify === "function", "BULL_X402_ORIGINAL_ADMISSION_REQUIRED");
    check(typeof enqueue === "function", "BULL_X402_ORIGINAL_JOB_REQUIRED");
    const n=parse(nonce,value);
    const first=this.tx(()=>this.admissionOriginal(n,auth));
    if(first.admission)return output(first,true);
    check(!first.disposition,"BULL_X402_ORIGINAL_DISPOSED");
    check(this.time()<first.offer.expires_at_seconds,"BULL_X402_ADMISSION_EXPIRED");
    let raw: unknown;
    try {
      raw = await verify(originalView(first));
    } catch (err) {
      if (err instanceof DomainError) throw err;
      check(false, "BULL_X402_ORIGINAL_ADMISSION_REQUIRED");
    }
    return this.tx(()=>{
      const original=this.admissionOriginal(n,auth);
      check(original.offer_digest===first.offer_digest &&
        original.reservation_id===first.reservation_id &&
        hash(original.candidate)===hash(first.candidate),
        "BULL_X402_ORIGINAL_ADMISSION_REQUIRED");
      // A concurrent successful consumer owns the original. Return history,
      // not a second queue action or new serving authorization.
      if(original.admission)return output(original,true);
      check(!original.disposition,"BULL_X402_ORIGINAL_DISPOSED");
      const proof=parse(qualifiedAdmissionSchema,raw);
      const at=this.time();
      checkAdmissionProof(original,proof,at);
      const view=originalView(original);
      const immutable=Object.freeze({...proof});
      const admitsFn = readAuthorityMethod(auth, "admits", "BULL_X402_ADMISSION_AUTHORITY_REQUIRED");
      let admitted: unknown;
      try {
        admitted = admitsFn.call(auth, view.offer, view.candidate, immutable);
      } catch (err) {
        if (err instanceof DomainError) throw err;
        check(false, "BULL_X402_ADMISSION_AUTHORITY_REQUIRED");
      }
      check(admitted===true, "BULL_X402_ADMISSION_AUTHORITY_REQUIRED");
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
      let enqueuedId: unknown;
      try {
        enqueuedId = enqueue(body.job_id, view, immutable);
      } catch (err) {
        if (err instanceof DomainError) throw err;
        check(false, "BULL_X402_ORIGINAL_JOB_REQUIRED");
      }
      check(enqueuedId === body.job_id, "BULL_X402_ORIGINAL_JOB_REQUIRED");
      const committed=this.admissionOriginal(n,auth);
      check(!committed.disposition&&committed.admission?.admission_digest===admission.admission_digest,
        "BULL_X402_ORIGINAL_ADMISSION_REQUIRED");
      return output(committed,false);
    });
  }

  /** Host-only terminal recovery. The observer wrapper supplies actual
   * original-specific historical evidence; the synchronous trusted host
   * resolves current disposition authority and fee/work/mount receipts.
   * Store one monotonic receipt on the original row. No deletion, replacement,
   * queue action or serving/spending authorization.
   */
  async retainDisposition(value:string,auth:BullX402DispositionAuthority,
    verify:(original:ReturnType<typeof dispositionOriginalView>)=>Promise<unknown>,
    claim:BullX402DispositionClaimPin|null=null,
  ){
    readAuthorityMethod(auth, "qualifyDisposition", "BULL_X402_HOST_AUTHORITY_REQUIRED");
    check(typeof verify === "function", "BULL_X402_ORIGINAL_DISPOSITION_REQUIRED");
    const n=parse(nonce,value),requested=claim===null?null:parse(dispositionClaimPinSchema,claim);
    const first=this.tx(()=>this.admissionOriginal(n,auth));
    if(first.disposition){
      checkDispositionClaim(first.disposition,requested);
      return output(first,true);
    }
    const originalDigest=hash(dispositionOriginalView(first));
    let raw: unknown;
    try {
      raw = await verify(dispositionOriginalView(first));
    } catch (err) {
      if (err instanceof DomainError) throw err;
      check(false, "BULL_X402_ORIGINAL_DISPOSITION_REQUIRED");
    }
    return this.tx(()=>{
      const original=this.admissionOriginal(n,auth);
      check(hash(dispositionOriginalView(original))===originalDigest,"BULL_X402_ORIGINAL_DISPOSITION_REQUIRED");
      if(original.disposition){
        checkDispositionClaim(original.disposition,requested);
        return output(original,true);
      }
      if(raw===null)return null;
      const proof=parse(dispositionProofSchema,raw);
      const qualifyFn = readAuthorityMethod(auth, "qualifyDisposition", "BULL_X402_HOST_AUTHORITY_REQUIRED");
      let qualification: unknown;
      try {
        qualification = qualifyFn.call(auth, dispositionOriginalView(original), freezeEvidence(proof));
      } catch (err) {
        if (err instanceof DomainError) throw err;
        check(false, "BULL_X402_HOST_AUTHORITY_REQUIRED");
      }
      if(qualification===null)return null;
      const qualified=parse(dispositionQualificationSchema,qualification);
      const current=this.admissionOriginal(n,auth);
      check(!current.disposition&&hash(dispositionOriginalView(current))===originalDigest,"BULL_X402_ORIGINAL_DISPOSITION_REQUIRED");
      const body={schema:"spawn.bull-x402-retained-disposition.v1" as const,
        proof,qualification:qualified,admission_digest:current.admission?.admission_digest??null,
        job_id:current.admission?.job_id??null,recorded_at_seconds:this.time()};
      const receipt={...body,disposition_digest:hash(body)};
      checkDisposition(current,receipt);
      checkDispositionClaim(receipt,requested);
      this.sql.exec("UPDATE bull_x402_nonce_journal SET disposition=? WHERE nonce=? AND offer_digest=? AND reservation_id=? AND disposition IS NULL",
        JSON.stringify(receipt),n,current.offer_digest,current.reservation_id);
      const committed=this.admissionOriginal(n,auth);
      check(committed.disposition?.disposition_digest===receipt.disposition_digest,
        "BULL_X402_ORIGINAL_DISPOSITION_REQUIRED");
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
