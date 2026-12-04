import { z } from "zod";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { bullHireChains } from "./bull-hire";
import {requireBaseBullCrossRailExclusive} from "./bull-cross-rail-lock";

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
const uint = z.string().regex(/^[1-9][0-9]{0,77}$/).refine(v => BigInt(v) < 1n << 256n);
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
};
type Row = {
  nonce: string; request_id: string; offer_digest: string; offer: string;
  agreement_id: string | null; funding_tx: string | null;
  reservation_id: string | null; reserved_at_seconds: number | null;
};
type Tx = <T>(fn: () => T) => T;
type Authority = {
  // A synchronous trusted host recheck, NOT a caller supplied "approved" flag.
  allows(offer: Readonly<Offer>, candidate: Readonly<Candidate> | null): boolean;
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
function output(saved: Stored, replay: boolean) {
  return {
    ...structuredClone(saved),
    status: saved.candidate ? "original_candidate_held" as const : "offer_issued" as const,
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
 * agreement, or funding transaction. No cleanup/release or serving API here.
 * Separate chain evidence and host idempotent delivery are still required.
 */
export class BullX402NonceJournal {
  constructor(private sql: SqlLike, private tx: Tx, private now = Date.now) {
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_x402_nonce_journal(
      nonce TEXT PRIMARY KEY NOT NULL,
      request_id TEXT UNIQUE NOT NULL,
      offer_digest TEXT UNIQUE NOT NULL,
      offer TEXT NOT NULL,
      agreement_id TEXT UNIQUE,
      funding_tx TEXT UNIQUE,
      reservation_id TEXT UNIQUE,
      reserved_at_seconds INTEGER,
      CHECK ((agreement_id IS NULL AND funding_tx IS NULL AND reservation_id IS NULL AND reserved_at_seconds IS NULL)
        OR (agreement_id IS NOT NULL AND funding_tx IS NOT NULL AND reservation_id IS NOT NULL AND reserved_at_seconds IS NOT NULL))
    )`);
  }
  private time() { return parse(seconds, Math.floor(this.now()/1000)); }
  private saved(n: string): Stored | null {
    const row = rows<Row>(this.sql, "SELECT * FROM bull_x402_nonce_journal WHERE nonce=?", n)[0];
    if (!row) return null;
    try {
      const offer = exactOffer(JSON.parse(row.offer));
      check(offer.requirements.extra.nonce === n && row.nonce === n &&
        offer.request_id === row.request_id && offerHash(offer) === row.offer_digest);
      const unbound = row.agreement_id === null && row.funding_tx === null &&
        row.reservation_id === null && row.reserved_at_seconds === null;
      if (unbound) return {offer,offer_digest:row.offer_digest,candidate:null,
        reservation_id:null,reserved_at_seconds:null};
      const candidate = parse(candidateSchema, {agreement_id:row.agreement_id,
        funding_transaction_hash:row.funding_tx});
      const time = parse(seconds,row.reserved_at_seconds);
      check(row.funding_tx === candidate.funding_transaction_hash &&
        time >= offer.issued_at_seconds && time < offer.expires_at_seconds &&
        reservationHash(row.offer_digest,candidate) === row.reservation_id);
      return {offer,offer_digest:row.offer_digest,candidate,
        reservation_id:row.reservation_id,reserved_at_seconds:time};
    } catch { throw new DomainError("BULL_X402_JOURNAL_CORRUPT",500); }
  }
  issue(input: BullX402Offer, auth: Authority) {
    const offer = exactOffer(input), h = offerHash(offer), n = offer.requirements.extra.nonce;
    return this.tx(() => {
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
      this.sql.exec("INSERT INTO bull_x402_nonce_journal(nonce,request_id,offer_digest,offer) VALUES(?,?,?,?)",
        n,offer.request_id,h,JSON.stringify(offer));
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
