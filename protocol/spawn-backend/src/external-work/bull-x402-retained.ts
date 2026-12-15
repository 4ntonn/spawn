import { z } from "zod";
import { assert, DomainError, hash } from "../common";
import { bullHireChains } from "./bull-hire";

// Canonical retained-original codec shared by the journal and read-only
// capacity accounting. This module does not mount tables or grant authority.
export const base = bullHireChains.base;
export const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const evmHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).toLowerCase();
export const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).toLowerCase();
export const nonce = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const identity = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
// Zod runs this refine even after the regex failed; never hand BigInt non-digits.
const uintText = /^[1-9][0-9]{0,77}$/;
const uint = z.string().regex(uintText).refine(v => uintText.test(v) && BigInt(v) < 1n << 256n);
export const seconds = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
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
export const candidateSchema = z.object({
  agreement_id: uint,
  funding_transaction_hash: evmHash,
}).strict();
// This is a HOST-QUALIFIED proof reference, not an x402 client payload or
// the existing read-only chain observation. The host must independently
// validate the referenced source, canonical lock/plan, service permission,
// fee/authority disposition and singleton mount before returning this shape.
export const qualifiedAdmissionSchema = z.object({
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
export type QualifiedAdmission=z.infer<typeof qualifiedAdmissionSchema>;
type Admission=z.infer<typeof admissionSchema>;
export type BullX402QualifiedAdmissionProof=z.input<typeof qualifiedAdmissionSchema>;
type Offer = z.infer<typeof offerSchema>;
type Candidate = z.infer<typeof candidateSchema>;
export type BullX402Offer = z.input<typeof offerSchema>;
export type BullX402Candidate = z.input<typeof candidateSchema>;
export type Stored = {
  offer: Offer;
  offer_digest: string;
  candidate: Candidate | null;
  reservation_id: string | null;
  reserved_at_seconds: number | null;
  admission?: Admission;
  disposition?: Disposition;
};
export type Bound = Stored & {candidate:Candidate; reservation_id:string; reserved_at_seconds:number};
export type Row = {
  nonce: string; request_id: string; offer_digest: string; offer: string;
  agreement_id: string | null; funding_tx: string | null;
  reservation_id: string | null; reserved_at_seconds: number | null;
  admission: string | null;
  seller_installation: string | null;
  disposition: string | null;
};
export type Tx = <T>(fn: () => T) => T;
export type Authority = {
  // A synchronous trusted host recheck, NOT a caller supplied "approved" flag.
  allows(offer: Readonly<Offer>, candidate: Readonly<Candidate> | null): boolean;
};
/** Only the trusted host may implement these ports. admits is a synchronous
 * current-authorization/capacity/proof recheck in the shared transaction,
 * not an applicant's approval boolean. A proof digest is not evidence by itself. */
export type BullX402AdmissionAuthority = Authority & {
  admits(offer:Readonly<Offer>,candidate:Readonly<Candidate>,proof:Readonly<QualifiedAdmission>):boolean;
};
export function check(ok: unknown, code = "BULL_X402_REPLAY_MISMATCH"): asserts ok {
  assert(ok, code, 409);
}
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  try {
    const p = schema.safeParse(input);
    check(p.success, "BULL_X402_INVALID_INPUT");
    return p.data;
  } catch (err) {
    if (err instanceof DomainError) throw err;
    check(false, "BULL_X402_INVALID_INPUT");
  }
}
export function exactOffer(input: unknown) {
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
export const offerHash = (offer: Offer) => hash({schema:"spawn.bull-x402-offer.v1",offer});
export const reservationHash = (offer_digest: string, candidate: Candidate) =>
  hash({schema:"spawn.bull-x402-reservation.v1",offer_digest,candidate,
    chain_id:base.id,contract:base.agreement});
function frozenOffer(offer: Offer): Readonly<Offer> {
  const copy = structuredClone(offer);
  Object.freeze(copy.requirements.extra);
  Object.freeze(copy.requirements);
  return Object.freeze(copy);
}
export function authorized(auth: Authority, offer: Offer, candidate: Candidate | null) {
  check(auth !== null && typeof auth === "object", "BULL_X402_HOST_AUTHORITY_REQUIRED");
  let allowsFn: unknown;
  try {
    allowsFn = (auth as Record<string, unknown>).allows;
  } catch {
    check(false, "BULL_X402_HOST_AUTHORITY_REQUIRED");
  }
  check(typeof allowsFn === "function", "BULL_X402_HOST_AUTHORITY_REQUIRED");
  let allowed: unknown;
  try {
    allowed = (allowsFn as Authority["allows"]).call(
      auth,
      frozenOffer(offer),
      candidate && Object.freeze({ ...candidate }),
    );
  } catch (err) {
    if (err instanceof DomainError) throw err;
    check(false, "BULL_X402_HOST_AUTHORITY_REQUIRED");
  }
  check(allowed === true, "BULL_X402_HOST_AUTHORITY_REQUIRED");
}
export function originalJobId(original:Bound) {
  return "bull_x402_"+hash({schema:"spawn.bull-x402-job.v1",offer_digest:original.offer_digest,
    reservation_id:original.reservation_id,request_digest:original.offer.request_digest}).slice(7);
}
export function originalView(original:Bound) {
  return Object.freeze({
    offer:frozenOffer(original.offer),offer_digest:original.offer_digest,
    candidate:Object.freeze({...original.candidate}),reservation_id:original.reservation_id,
    reserved_at_seconds:original.reserved_at_seconds,
  });
}
export function checkAdmissionProof(original:Bound,proof:QualifiedAdmission,at:number) {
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
export function output(saved: Stored, replay: boolean) {
  return {
    ...structuredClone(saved),
    status: saved.disposition ? "original_disposed" as const :
      saved.admission ? "original_consumed" as const :
      saved.candidate ? "original_candidate_held" as const : "offer_issued" as const,
    replay,
    independent_lock_verification_required: true as const,
    funding_verified: false as const,
    settlement_verified: false as const,
    authorized_to_serve: false as const,
    authorized_to_spend: false as const,
  };
}


const position=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const terminalSchema=z.object({
  kind:z.enum(["release","refund"]),transaction_hash:evmHash,block_hash:evmHash,block_number:position,
  transaction_index:position,block_timestamp_seconds:seconds,caller:address,recipient:address,
  amount_micro:uint,token:address,contract:address,
  disposition:z.enum(["principal_transfer_observed","deferred_credit_observed"]),
}).strict();
const claimSchema=z.object({
  agreement_id:uint,kind:z.enum(["release","refund"]),transaction_hash:evmHash,
  block_hash:evmHash,block_number:position,transaction_index:position,
  recipient:address,amount_micro:uint,token:address,contract:address,
}).strict();
export const dispositionClaimPinSchema=z.object({transaction_hash:evmHash,recipient:address}).strict();
export type BullX402DispositionClaimPin=z.input<typeof dispositionClaimPinSchema>;
export const dispositionProofSchema=z.object({
  schema:z.literal("spawn.bull-x402-terminal-proof.v1"),
  offer_digest:digest,reservation_id:digest,plan_digest:digest,
  lock:z.object({agreement_id:uint,transaction_hash:evmHash,block_hash:evmHash,block_number:position}).strict(),
  terminal:terminalSchema,claim:claimSchema.nullable(),
  source_evidence_digests:z.tuple([digest,digest]),
}).strict();
export const dispositionQualificationSchema=z.object({
  chain_qualification_digest:digest,fee_reconciliation_digest:digest,
  work_disposition_digest:digest,mount_audit_digest:digest,
}).strict();
const dispositionBodySchema=z.object({
  schema:z.literal("spawn.bull-x402-retained-disposition.v1"),
  proof:dispositionProofSchema,qualification:dispositionQualificationSchema,
  admission_digest:digest.nullable(),job_id:identity.nullable(),recorded_at_seconds:seconds,
}).strict();
export const dispositionSchema=dispositionBodySchema.extend({disposition_digest:digest}).strict();
type Disposition=z.infer<typeof dispositionSchema>;
export type BullX402DispositionProof=z.infer<typeof dispositionProofSchema>;
export type BullX402DispositionQualification=z.infer<typeof dispositionQualificationSchema>;
export function freezeEvidence<T>(value:T):Readonly<T>{
  const copy=structuredClone(value);
  function freeze(v:unknown){
    if(v!==null&&typeof v==="object"){
      for(const child of Object.values(v))freeze(child);
      Object.freeze(v);
    }
  }
  freeze(copy);
  return copy;
}
export function dispositionOriginalView(original:Bound){
  return freezeEvidence({...originalView(original),
    admission_digest:original.admission?.admission_digest??null,
    job_id:original.admission?.job_id??null});
}
/** Trusted current host must resolve actual chain/deployment, fee and work
 * disposition (including exact admitted job terminality or no admitted job)
 * and mount evidence. Hash references alone are not proof. A terminal chain
 * transfer cannot by itself retire an outstanding job or fee obligation. */
export type BullX402DispositionAuthority=Authority & {
  qualifyDisposition(original:ReturnType<typeof dispositionOriginalView>,proof:Readonly<BullX402DispositionProof>):BullX402DispositionQualification|null;
};
export function checkDisposition(original:Bound,value:Disposition){
  const {disposition_digest,...body}=value;
  const p=body.proof,t=p.terminal,c=p.claim,lock=p.lock,offer=original.offer;
  check(disposition_digest===hash(body)&&p.offer_digest===original.offer_digest&&
    p.reservation_id===original.reservation_id&&lock.agreement_id===original.candidate.agreement_id&&
    lock.transaction_hash===original.candidate.funding_transaction_hash&&
    t.block_number>lock.block_number&&t.transaction_hash!==lock.transaction_hash&&
    t.amount_micro===offer.requirements.amount&&t.token===base.token&&t.contract===base.agreement&&
    t.recipient===(t.kind==="release"?offer.requirements.payTo:offer.payer)&&
    body.recorded_at_seconds>=original.reserved_at_seconds&&body.recorded_at_seconds>=t.block_timestamp_seconds&&
    body.admission_digest===(original.admission?.admission_digest??null)&&body.job_id===(original.admission?.job_id??null)&&
    (!original.admission||(p.plan_digest===original.admission.proof.approved_plan_digest&&
      body.recorded_at_seconds>=original.admission.consumed_at_seconds)),
    "BULL_X402_DISPOSITION_EVIDENCE_MISMATCH");
  check(c===null?t.disposition==="principal_transfer_observed":
    t.disposition==="deferred_credit_observed"&&c.agreement_id===lock.agreement_id&&c.kind===t.kind&&
    c.block_number>t.block_number&&c.transaction_hash!==t.transaction_hash&&c.transaction_hash!==lock.transaction_hash&&
    c.amount_micro===t.amount_micro&&c.token===t.token&&c.contract===t.contract&&
    c.recipient!=="0x"+"0".repeat(40),
    "BULL_X402_DISPOSITION_EVIDENCE_MISMATCH");
}
export function checkDispositionClaim(value:Disposition,requested:z.infer<typeof dispositionClaimPinSchema>|null){
  const claim=value.proof.claim;
  check(requested===null?claim===null:!!claim&&claim.transaction_hash===requested.transaction_hash&&claim.recipient===requested.recipient,
    "BULL_X402_ORIGINAL_DISPOSITION_REQUIRED");
}

export function decodeBullX402Original(row:Row,n:string):Stored {
    try {
      const offer = exactOffer(JSON.parse(row.offer));if(JSON.stringify(offer)!==row.offer)throw Error();
      check(offer.requirements.extra.nonce === n && row.nonce === n &&
        offer.request_id === row.request_id && offerHash(offer) === row.offer_digest &&
        (row.seller_installation===null || row.seller_installation===offer.seller_installation));
      const unbound = row.agreement_id === null && row.funding_tx === null &&
        row.reservation_id === null && row.reserved_at_seconds === null;
      if (unbound) {
        check(row.admission===null&&row.disposition===null,"BULL_X402_ADMISSION_CORRUPT");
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
        const admission=parse(admissionSchema,JSON.parse(row.admission));if(JSON.stringify(admission)!==row.admission)throw Error();
        checkConsumed(original,admission);
        original.admission=admission;
      }
      if(row.disposition!==null){
        const disposition=parse(dispositionSchema,JSON.parse(row.disposition));if(JSON.stringify(disposition)!==row.disposition)throw Error();
        checkDisposition(original,disposition);
        original.disposition=disposition;
      }
      return original;
    } catch { throw new DomainError("BULL_X402_JOURNAL_CORRUPT",500); }
  }
