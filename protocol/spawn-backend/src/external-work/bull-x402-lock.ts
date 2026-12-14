import { z } from "zod";
import { Interface } from "ethers/abi";
import { assert, DomainError, hash } from "../common";
import {
  readOriginalBaseBullLock, baseBullBlockAt, baseBullQuantity,
  baseBullTransaction, finalizedBaseBullReceipt, baseBullPositionedLog,
  matchBaseBullTerminalReceiptEvents, findBaseBullTerminalBlock,
  verifyBaseBullExclusiveCreditClaim,
  type BullBaseRpc, type BaseBullFundingTerms, type BaseBullCredit,
} from "./bull-base-funding";
import { bullHireChains } from "./bull-hire";
import type { BullX402NonceJournal, BullX402DispositionAuthority, BullX402DispositionClaimPin } from "./bull-x402-nonce";
import { dispositionClaimPinSchema, parse as parseRetained } from "./bull-x402-retained";
import { bullX402ObservedCommitment, BULL_X402_OBSERVED_COMMITMENT_PROFILE } from "./bull-x402-commitment";

// Verified Base v5 source:
// https://sourcify.dev/server/v2/contract/8453/0x6d2497add067d06490b6d9ed2a1f80710b4ec404?fields=abi,sources
// Kind.Unless = 5. Only target may object before value; attested[id][0]
// means OBJECTED, not approved. Release requires time >= value, no
// objection and time <= expiry; refund requires time > expiry.
// The nonce hash must match the locally reproduced prepare-vector profile
// AND the independently approved retained pin. This is empirical evidence,
// not an authenticated upstream implementation or permission to serve.
const base = bullHireChains.base;
const creation = new Interface(["function createAgreement(tuple(address payee,address asset,uint256 amount,uint64 expiry,bytes32 termsHash,tuple(uint8 kind,address target,bytes data,uint256 value)[] conditions) p,tuple(uint256 feeWei,uint64 expiry,bytes sig) q) payable returns(uint256)"]);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const evmHash = z.string().regex(/^0x[0-9a-f]{64}$/);
const seconds = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const pinSchema = z.object({
  offer_digest: digest, reservation_id: digest,
  terms_hash: evmHash, window_ends_at_seconds: seconds,
  agreement_expires_at_seconds: seconds,
  minimum_remaining_window_seconds: seconds,
  minimum_refund_delay_seconds: seconds,
}).strict();
export type BullX402ApprovedLockPin = z.input<typeof pinSchema>;
type Authority = Parameters<BullX402NonceJournal["read"]>[1];
type PinReader = (offerDigest: string, reservationId: string) => unknown;
const header = z.object({ number: baseBullQuantity, hash: evmHash, timestamp: baseBullQuantity });
const word = (value: string | number | bigint) => BigInt(value).toString(16).padStart(64,"0");
const wordHex = (...values: (string | number | bigint)[]) => "0x"+values.map(word).join("");
function check(ok: unknown): asserts ok {
  assert(ok,"BULL_X402_LOCK_EVIDENCE_MISMATCH",409);
}
// Decode and compare the actual historical creation call, not merely its
// selector. Fee value/quote chronology is observed, not approval or an
// independently checked fee cap/signature/aggregate wallet fee budget.
function matchCreation(input:string, value:bigint, terms:BaseBullFundingTerms,
  end:number, blockTime:bigint) {
  check(/^0x(?:[0-9a-f]{2})+$/.test(input) && input.length<=16386);
  let decoded: unknown[];
  try {
    decoded=creation.decodeFunctionData("createAgreement",input).toArray(true);
    check(creation.encodeFunctionData("createAgreement",decoded)===input);
  } catch { check(false); }
  const [params,quote]=decoded as [
    [string,string,bigint,bigint,string,[bigint,string,string,bigint][]],
    [bigint,bigint,string],
  ];
  const [payee,asset,amount,expiry,termsHash,conditions]=params;
  check(payee.toLowerCase()===terms.payee && asset.toLowerCase()===terms.token &&
    amount===BigInt(terms.amount_micro) && expiry===BigInt(terms.expires_at_seconds) &&
    termsHash.toLowerCase()===terms.terms_hash && conditions.length===1);
  const [kind,target,data,until]=conditions[0];
  check(kind===5n && target.toLowerCase()===terms.arbiter && data==="0x" &&
    until===BigInt(end) && value===quote[0] && quote[1]>=blockTime &&
    /^0x[0-9a-fA-F]{130}$/.test(quote[2]));
}
function readJournal(journal: BullX402NonceJournal, nonce: string, authority: Authority) {
  check(journal !== null && typeof journal === "object");
  let readFn: unknown;
  try {
    readFn = (journal as unknown as Record<string, unknown>).read;
  } catch {
    check(false);
  }
  check(typeof readFn === "function");
  try {
    return (readFn as BullX402NonceJournal["read"]).call(journal, nonce, authority);
  } catch (err) {
    if (err instanceof DomainError) throw err;
    check(false);
  }
}
async function retainJournalDisposition(
  journal: BullX402NonceJournal,
  ...args: Parameters<BullX402NonceJournal["retainDisposition"]>
) {
  check(journal !== null && typeof journal === "object");
  let retainFn: unknown;
  try {
    retainFn = (journal as unknown as Record<string, unknown>).retainDisposition;
  } catch {
    check(false);
  }
  check(typeof retainFn === "function");
  try {
    return await (retainFn as BullX402NonceJournal["retainDisposition"]).apply(journal, args);
  } catch (err) {
    if (err instanceof DomainError) throw err;
    check(false);
  }
}
function pin(read: PinReader, offer: string, reservation: string) {
  check(typeof read === "function");
  let raw: unknown;
  try {
    raw = read(offer, reservation);
  } catch (err) {
    if (err instanceof DomainError) throw err;
    check(false);
  }
  const p = pinSchema.safeParse(raw);
  check(p.success && p.data.offer_digest===offer && p.data.reservation_id===reservation);
  return p.data;
}
type Header = z.infer<typeof header>;
function same(a: Header,b: Header) {
  return a.number===b.number && a.hash===b.hash && a.timestamp===b.timestamp;
}
async function snapshot(terms: BaseBullFundingTerms, id: string,
  end: number, atBlock: Header, rpc: BullBaseRpc) {
  const at={blockHash:atBlock.hash,requireCanonical:true};
  const call=(data:string)=>rpc("eth_call",[{to:base.agreement,data},at]);
  const [state,conditions,flag]=await Promise.all([
    call("0xd5a7420d"+word(id)),
    call("0x3c5da3e1"+word(id)),
    call("0x1845a4af"+word(id)+word(0)),
  ]);
  const values=[terms.payer,terms.payee,terms.token,terms.amount_micro,terms.expires_at_seconds];
  const variants=[1,2,3].map(status=>wordHex(...values,status,terms.terms_hash));
  const position=typeof state==="string"?variants.indexOf(state.toLowerCase()):-1;
  check(position>=0);
  // Exact canonical ABI encoding of one Condition[] entry, empty bytes.
  check(typeof conditions==="string" && conditions.toLowerCase()===
    wordHex(32,1,32,5,terms.arbiter,128,end,0));
  check(flag===wordHex(0)||flag===wordHex(1));
  const objected=flag===wordHex(1);
  if(position===1)check(!objected && atBlock.timestamp>=BigInt(end));
  if(position===2)check(atBlock.timestamp>BigInt(terms.expires_at_seconds));
  return {status:(["open","released","refunded"] as const)[position],objected};
}

/**
 * Host-only archival observation from the retained candidate and a trusted
 * durable plan resolver (not a client-supplied approval flag/hash). Read both
 * again after awaited RPCs. Existing original-lock checks verify the actual
 * finalized Base receipt, payer, AgreementCreated log and exact USDC move.
 * No general order-journal, signing, payout or HTTP admission modification.
 */
async function readBullX402Lock(
  journal: BullX402NonceJournal, nonce: string, authority: Authority,
  readApprovedPin: PinReader, executionRpc: BullBaseRpc,
) {
  const original=readJournal(journal,nonce,authority);
  check(original?.candidate && original.reservation_id);
  const expected=pin(readApprovedPin,original.offer_digest,original.reservation_id);
  const {offer,candidate}=original;
  const rq=offer.requirements;
  const commitment=bullX402ObservedCommitment({
    payTo:rq.payTo,nonce:rq.extra.nonce,resource:rq.extra.resource,
  });
  // Do not let even a self-consistent substituted pin/receipt bypass the
  // original offer. No RPC should be necessary to reject a changed commitment.
  check(expected.terms_hash===commitment);
  const end=expected.window_ends_at_seconds,expiry=expected.agreement_expires_at_seconds;
  check(expected.minimum_remaining_window_seconds<=rq.extra.windowSeconds &&
    expiry>end && expiry-end>=expected.minimum_refund_delay_seconds);
  // A transport error/absence cannot establish that no effect occurred.
  const rpc: BullBaseRpc=async(method,params)=>{
    try{return await executionRpc(method,params);}
    catch{throw new DomainError("BULL_X402_LOCK_RPC_UNAVAILABLE",503,true);}
  };
  const terms:BaseBullFundingTerms={
    chain:"base",contract:base.agreement,token:base.token,
    payer:offer.payer,payee:rq.payTo,arbiter:rq.extra.arbiter,
    amount_micro:rq.amount,terms_hash:commitment,expires_at_seconds:expiry,
  };
  const proof=await readOriginalBaseBullLock(terms,candidate.funding_transaction_hash,rpc);
  if(!proof)return null;
  check(proof.lock.agreement_id===candidate.agreement_id &&
    proof.block.timestamp>=BigInt(offer.issued_at_seconds) &&
    proof.block.timestamp<BigInt(offer.expires_at_seconds) &&
    BigInt(end)-proof.block.timestamp>=BigInt(expected.minimum_remaining_window_seconds) &&
    BigInt(end)-proof.block.timestamp<=BigInt(rq.extra.maxWindowSeconds) &&
    proof.finalized.timestamp>=proof.block.timestamp &&
    proof.finalized.number>=proof.block.number &&
    proof.finalized.number<=BigInt(Number.MAX_SAFE_INTEGER) &&
    proof.finalized.timestamp<=BigInt(Number.MAX_SAFE_INTEGER));
  // Cross-check exact direct transaction identity; no fabricated outer call.
  const raw=baseBullTransaction.extend({
    blockNumber:baseBullQuantity,transactionIndex:baseBullQuantity,
  }).safeParse(await rpc("eth_getTransactionByHash",[candidate.funding_transaction_hash]));
  check(raw.success && raw.data.hash===candidate.funding_transaction_hash &&
    raw.data.blockHash===proof.block.hash && raw.data.blockNumber===proof.block.number &&
    raw.data.transactionIndex===proof.fundingIndex &&
    raw.data.from===offer.payer && raw.data.to===base.agreement &&
    raw.data.input.startsWith("0x8952f925"));
  matchCreation(raw.data.input,raw.data.value,terms,end,proof.block.timestamp);
  const initial=await snapshot(terms,candidate.agreement_id,end,proof.block,rpc);
  check(initial.status==="open");
  const current=await snapshot(terms,candidate.agreement_id,end,proof.finalized,rpc);
  check(!initial.objected||current.objected);
  // Recheck anchors and finality after reading condition state. Preserve
  // observations rather than treating current open/terminal state as payment.
  check(same(await baseBullBlockAt(proof.block.number,rpc),proof.block) &&
    same(await baseBullBlockAt(proof.finalized.number,rpc),proof.finalized));
  const latest=header.safeParse(await rpc("eth_getBlockByNumber",["finalized",false]));
  check(latest.success);
  if(latest.data.number<proof.finalized.number)return null;
  check(latest.data.timestamp>=proof.finalized.timestamp &&
    (latest.data.number!==proof.finalized.number||same(latest.data,proof.finalized)));
  recheckRetainedLock(journal,nonce,authority,readApprovedPin,original.offer_digest,
    original.reservation_id,hash(candidate),hash(expected));
  const evidence={
    schema:"spawn.bull-x402-lock-observation.v1" as const,
    offer_digest:original.offer_digest,reservation_id:original.reservation_id,
    plan_digest:hash(expected),lock:proof.lock,
    funding_timestamp_seconds:Number(proof.block.timestamp),
    window_ends_at_seconds:end,agreement_expires_at_seconds:expiry,
    finalized_block_number:Number(proof.finalized.number),
    finalized_block_hash:proof.finalized.hash,
    finalized_timestamp_seconds:Number(proof.finalized.timestamp),
    state:current,objected_at_funding:initial.objected,
    principal_lock_observed:true as const,exact_approved_terms_hash_observed:true as const,
    nonce_commitment_profile:BULL_X402_OBSERVED_COMMITMENT_PROFILE,
    nonce_commitment_hash:commitment,
    nonce_commitment_matches_observed_profile:true as const,
    // Upstream implementation/source and real funded replay are separate.
    nonce_commitment_verified:false as const,funding_verified:false as const,
    settlement_verified:false as const,authorized_to_serve:false as const,
    authorized_to_spend:false as const,
  };
  return {evidence:{...evidence,evidence_digest:hash(evidence)}, terms, expected,
    original, proof, rpc};
}

function recheckRetainedLock(
  journal:BullX402NonceJournal, nonce:string, authority:Authority,
  readApprovedPin:PinReader, offerDigest:string, reservationId:string,
  candidateDigest:string, planDigest:string,
) {
  const again=readJournal(journal,nonce,authority);
  check(again?.candidate && again.offer_digest===offerDigest &&
    again.reservation_id===reservationId && hash(again.candidate)===candidateDigest);
  check(hash(pin(readApprovedPin,offerDigest,reservationId))===planDigest);
}

/** Public lock observer keeps the existing result shape. */
export async function observeBullX402Lock(
  ...args:Parameters<typeof readBullX402Lock>
) {
  return (await readBullX402Lock(...args))?.evidence??null;
}

const releasedTopic="0x3bfce8de0db7450cc169b94323c210e69a36c6a4a58c9f5d96bec4973adce392";
const refundedTopic="0x7ca5472b7ea78c2c0141c5a12ee6d170cf4ce8ed06be3d22c8252ddfc7a6a2c4";

/**
 * Discover the original direct-call x402 terminal disposition using the
 * already-qualified lock observation and historical canonical state.
 * Credit creation is distinct from principal transfer and from later claim
 * attribution. A contract state or log search alone is never a payment proof.
 * No new signing, financial state mutation, service, replacement or spend
 * authority. Indirect calls and same-block funding/settlement stay held.
 */
export async function discoverBullX402Terminal(
  journal:BullX402NonceJournal, nonce:string, authority:Authority,
  readApprovedPin:PinReader, executionRpc:BullBaseRpc,
) {
  const observed=await readBullX402Lock(journal,nonce,authority,readApprovedPin,executionRpc);
  if(!observed)return null;
  const {evidence,terms,expected,original,proof,rpc}=observed;
  if(evidence.state.status==="open")return null;
  const kind=evidence.state.status==="released"?"release":"refund";
  const status=kind==="release"?1:2;
  const id=evidence.lock.agreement_id;
  const end=expected.window_ends_at_seconds;
  const readState=async(b:Header)=>snapshot(terms,id,end,b,rpc);
  const stateCode=async(b:Header)=>{
    const state=await readState(b);
    check(!evidence.objected_at_funding || state.objected);
    // The objection flag cannot be reset, even on a refunded agreement.
    check(!state.objected || evidence.state.objected);
    return state.status==="open"?0:state.status==="released"?1:2;
  };
  const block=await findBaseBullTerminalBlock(proof.block.number,proof.finalized.number,
    status,stateCode,rpc);
  check(block.number>proof.block.number && block.timestamp>=proof.block.timestamp &&
    block.timestamp<=proof.finalized.timestamp && await stateCode(block)===status);
  const preceding=await baseBullBlockAt(block.number-1n,rpc);
  check(preceding.timestamp>=proof.block.timestamp && preceding.timestamp<=block.timestamp &&
    await stateCode(preceding)===0);
  check(kind==="release"
    ? block.timestamp>=BigInt(end) && block.timestamp<=BigInt(terms.expires_at_seconds)
    : block.timestamp>BigInt(terms.expires_at_seconds));
  const topic=kind==="release"?releasedTopic:refundedTopic;
  const query=z.array(baseBullPositionedLog).length(1).safeParse(await rpc("eth_getLogs",[{
    address:base.agreement,blockHash:block.hash,topics:[topic,wordHex(id)],
  }]));
  check(query.success);
  const [event]=query.data;
  const beneficiary=kind==="release"?terms.payee:terms.payer;
  check(event.address===base.agreement && event.blockHash===block.hash &&
    event.blockNumber===block.number && event.topics.length===3 &&
    event.topics[0]===topic && event.topics[1]===wordHex(id) &&
    event.topics[2]===wordHex(beneficiary) && event.data===wordHex(terms.amount_micro) &&
    event.transactionHash!==evidence.lock.transaction_hash);
  const tx=event.transactionHash;
  const terminal=await finalizedBaseBullReceipt(tx,rpc);
  if(!terminal)return null;
  check(same(terminal.block,block) && terminal.receipt.transactionIndex===event.transactionIndex &&
    terminal.finalized.number>=proof.finalized.number &&
    terminal.finalized.timestamp>=proof.finalized.timestamp &&
    (terminal.finalized.number!==proof.finalized.number || same(terminal.finalized,proof.finalized)) &&
    terminal.receipt.logs.some(l=>l.address===event.address && l.transactionHash===tx &&
      l.blockHash===block.hash && l.data===event.data &&
      l.topics.length===event.topics.length && l.topics.every((v,i)=>v===event.topics[i])));
  const matched=matchBaseBullTerminalReceiptEvents(terms,id,kind,terminal.receipt);
  check(matched.recipient===beneficiary);
  const raw=baseBullTransaction.extend({blockNumber:baseBullQuantity,transactionIndex:baseBullQuantity})
    .safeParse(await rpc("eth_getTransactionByHash",[tx]));
  check(raw.success && raw.data.hash===tx && raw.data.blockHash===block.hash &&
    raw.data.blockNumber===block.number && raw.data.transactionIndex===event.transactionIndex &&
    raw.data.from===terminal.receipt.from && raw.data.to===base.agreement &&
    raw.data.value===0n && raw.data.input===(kind==="release"?"0x37bdc99b":"0x278ecde1")+word(id));
  // Independently pin the original and terminal anchors after all awaits.
  check(same(await baseBullBlockAt(proof.block.number,rpc),proof.block) &&
    same(await baseBullBlockAt(preceding.number,rpc),preceding) &&
    same(await baseBullBlockAt(block.number,rpc),block) &&
    same(await baseBullBlockAt(proof.finalized.number,rpc),proof.finalized) &&
    same(await baseBullBlockAt(terminal.finalized.number,rpc),terminal.finalized));
  const latest=header.safeParse(await rpc("eth_getBlockByNumber",["finalized",false]));
  check(latest.success);
  if(latest.data.number<terminal.finalized.number)return null;
  check(latest.data.timestamp>=terminal.finalized.timestamp &&
    (latest.data.number!==terminal.finalized.number || same(latest.data,terminal.finalized)));
  recheckRetainedLock(journal,nonce,authority,readApprovedPin,evidence.offer_digest,
    evidence.reservation_id,hash(original.candidate),evidence.plan_digest);
  const disposition={
    schema:"spawn.bull-x402-terminal-observation.v1" as const,
    offer_digest:evidence.offer_digest,reservation_id:evidence.reservation_id,
    plan_digest:evidence.plan_digest,lock:evidence.lock,
    lock_observation_digest:evidence.evidence_digest,
    nonce_commitment_profile:evidence.nonce_commitment_profile,
    nonce_commitment_hash:evidence.nonce_commitment_hash,
    terminal:{
      kind,transaction_hash:tx,block_hash:block.hash,block_number:Number(block.number),
      transaction_index:Number(event.transactionIndex),block_timestamp_seconds:Number(block.timestamp),
      caller:raw.data.from,recipient:beneficiary,amount_micro:terms.amount_micro,
      token:terms.token,contract:terms.contract,
      disposition:matched.disposition==="paid"?"principal_transfer_observed" as const:"deferred_credit_observed" as const,
    },
    finalized_block_number:evidence.finalized_block_number,finalized_block_hash:evidence.finalized_block_hash,
    principal_transfer_observed:matched.disposition==="paid",
    deferred_credit_observed:matched.disposition==="credit",
    // A historical credit event does not establish its current pool balance
    // or that any later withdrawal belongs to this particular agreement.
    credit_claim_qualified:false as const,
    nonce_commitment_verified:false as const,funding_verified:false as const,
    settlement_verified:false as const,authorized_to_serve:false as const,
    authorized_to_spend:false as const,replacement_authorized:false as const,
  };
  return {...disposition,evidence_digest:hash(disposition)};
}

/** Original-specific retrospective claim attribution. A verified direct
 * beneficiary call may name an alternate destination; it does not authorize
 * SPAWN to sign or submit that call. Read-only and fail-closed for pooled
 * competing credits, unavailable history and revoked host approval. */
export async function verifyBullX402CreditClaim(
  journal: BullX402NonceJournal, nonce: string, authority: Authority,
  readApprovedPin: PinReader, claimHash: string, expectedDestination: string,
  executionRpc: BullBaseRpc,
) {
  const rpc: BullBaseRpc = async(method,params) => {
    try { return await executionRpc(method,params); }
    catch { throw new DomainError("BULL_X402_LOCK_RPC_UNAVAILABLE",503,true); }
  };
  const original = await discoverBullX402Terminal(journal,nonce,authority,readApprovedPin,rpc);
  if (!original || !original.deferred_credit_observed) return null;
  const retained = readJournal(journal,nonce,authority);
  check(retained?.candidate && retained.offer_digest === original.offer_digest &&
    retained.reservation_id === original.reservation_id);
  const candidateDigest = hash(retained.candidate);
  check(hash(pin(readApprovedPin,original.offer_digest,original.reservation_id)) === original.plan_digest);
  const identity = (value: typeof original) => hash({
    offer_digest: value.offer_digest, reservation_id: value.reservation_id,
    plan_digest: value.plan_digest, lock: value.lock, terminal: value.terminal,
  });
  const expected = identity(original);
  const credit = (value: typeof original): BaseBullCredit => {
    const t = value.terminal;
    check(t.kind === "release" || t.kind === "refund");
    return {type:"credit",transaction_index:t.transaction_index,receipt:{
      agreement_id:value.lock.agreement_id,transaction_hash:t.transaction_hash,
      block_hash:t.block_hash,block_number:t.block_number,kind:t.kind,
      recipient:t.recipient,amount_micro:t.amount_micro,token:t.token,contract:t.contract,
    }};
  };
  const reobserve = async () => {
    const next = await discoverBullX402Terminal(journal,nonce,authority,readApprovedPin,rpc);
    if (!next) return null;
    check(next.deferred_credit_observed && identity(next) === expected);
    return credit(next);
  };
  const claim = await verifyBaseBullExclusiveCreditClaim(credit(original),claimHash,
    expectedDestination,rpc,reobserve);
  if (!claim) return null;
  // Reobserve ran within the shared verifier, before its final canonical
  // anchor checks. Recheck the original candidate and permission synchronously
  // after the last RPC, not by opening another unpinned asynchronous interval.
  recheckRetainedLock(journal,nonce,authority,readApprovedPin,original.offer_digest,
    original.reservation_id,candidateDigest,original.plan_digest);
  const {evidence_digest:_terminalDigest,...terminal} = original;
  const result = {...terminal,schema:"spawn.bull-x402-credit-claim-observation.v1" as const,
    terminal_observation_digest:original.evidence_digest,claim,
    principal_transfer_observed:true as const,credit_claim_qualified:true as const};
  return {...result,evidence_digest:hash(result)};
}


/** Observe both host-selected sources using the existing condition-specific
 * terminal and exclusive credit verifiers. Compare immutable original
 * transaction identities (not moving finalized heads); then recheck the
 * approved pin and trusted host disposition at the journal commit boundary.
 * Distinct functions are not proof of independent administration. No
 * live signer, fee/dispatch authority or replacement is introduced here.
 */
export async function reconcileBullX402Disposition(
  journal:BullX402NonceJournal,nonce:string,authority:BullX402DispositionAuthority,
  readApprovedPin:PinReader,primary:BullBaseRpc,secondary:BullBaseRpc,
  claim: BullX402DispositionClaimPin|null=null,
){
  const mismatch=(ok:unknown)=>assert(ok,"BULL_X402_DISPOSITION_EVIDENCE_MISMATCH",409);
  mismatch(primary!==secondary);
  const requested=claim===null?null:parseRetained(dispositionClaimPinSchema,claim);
  const read=async(rpc:BullBaseRpc)=>{
    if(requested){
      const observed=await verifyBullX402CreditClaim(journal,nonce,authority,readApprovedPin,
        requested.transaction_hash,requested.recipient,rpc);
      if(!observed)return null;
      const c=observed.claim;
      return {
        stable:{offer_digest:observed.offer_digest,reservation_id:observed.reservation_id,plan_digest:observed.plan_digest,
          lock:observed.lock,terminal:observed.terminal,claim:{
            agreement_id:c.agreement_id,kind:c.kind,transaction_hash:c.transaction_hash,block_hash:c.block_hash,
            block_number:c.block_number,transaction_index:c.transaction_index,
            recipient:c.recipient,amount_micro:c.amount_micro,token:c.token,contract:c.contract}},
        evidence_digest:observed.evidence_digest,
      };
    }
    const observed=await discoverBullX402Terminal(journal,nonce,authority,readApprovedPin,rpc);
    if(!observed||!observed.principal_transfer_observed||observed.deferred_credit_observed)return null;
    return {stable:{offer_digest:observed.offer_digest,reservation_id:observed.reservation_id,plan_digest:observed.plan_digest,
      lock:observed.lock,terminal:observed.terminal,claim:null},evidence_digest:observed.evidence_digest};
  };
  return retainJournalDisposition(journal,nonce,{
    allows:(offer,candidate)=>authority.allows(offer,candidate),
    qualifyDisposition:(original,proof)=>{
      check(hash(pin(readApprovedPin,original.offer_digest,original.reservation_id))===proof.plan_digest);
      const qualified=authority.qualifyDisposition(original,proof);
      check(hash(pin(readApprovedPin,original.offer_digest,original.reservation_id))===proof.plan_digest);
      return qualified;
    },
  },async()=>{
    const first=await read(primary);if(!first)return null;
    const second=await read(secondary);if(!second)return null;
    mismatch(hash(first.stable)===hash(second.stable));
    // Recheck both observations after the initial pair. Only their immutable
    // effect identity must stay equal; finalized tips may legitimately advance.
    const againA=await read(primary);if(!againA)return null;
    const againB=await read(secondary);if(!againB)return null;
    mismatch(hash(againA.stable)===hash(first.stable)&&hash(againB.stable)===hash(first.stable));
    return {schema:"spawn.bull-x402-terminal-proof.v1",...first.stable,
      source_evidence_digests:[againA.evidence_digest,againB.evidence_digest]};
  },requested);
}
