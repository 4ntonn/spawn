import {LaunchError,canonicalJson,cloneStructured,requireCondition,validateText} from '../metadata.js';
import {amount,lamports,frozen,policyBlockReason,normalizeEconomyPolicy,onlyFields,publicKey,requireStoredAuditEntry,requireUniqueProposalIds,snapshotOwnEnumerableObject} from './policy.js';
import type {EconomyBinding,EconomyPolicy,EconomyLedger,FinalizedFeeReceipt,EvaluatedEconomyProposal,EconomyTreasuryReport} from './types.js';
const RECEIPT_FIELDS=['receipt_id','economy_id','network','genesis_hash','mint_address','transaction_signature','slot','event_index','status','source','fee_basis','eligible_received_lamports','platform_received_lamports','source_distributed_lamports','source_dust_lamports','policy_version'];
const sourceCoordinate=(receipt:Pick<FinalizedFeeReceipt,'network'|'transaction_signature'|'event_index'>):string=>`${receipt.network}\n${receipt.transaction_signature}\n${receipt.event_index}`;
/** What makes a receipt a finalized, attributable fee of this binding. Reads no other receipt. Stored receipts are read with {zeroWidth:'stored'} by requireLedger; a new candidate receipt is checked strictly (default). */
function requireReceiptRecord(receipt:unknown,binding:EconomyBinding,{zeroWidth='refuse'}:{zeroWidth?:'refuse'|'visible'|'stored'}={}):asserts receipt is FinalizedFeeReceipt{
 onlyFields(receipt as object,RECEIPT_FIELDS,'UNKNOWN_FEE_RECEIPT_FIELD');
 const r=receipt as FinalizedFeeReceipt;
 validateText(r.receipt_id,300,'INVALID_RECEIPT_ID',{zeroWidth});validateText(r.transaction_signature,160,'INVALID_RECEIPT_SIGNATURE',{zeroWidth});
 requireCondition(r.status==='finalized'&&r.source==='pump_shared_creator_distribution'&&r.fee_basis==='creator_fees_received','UNVERIFIED_OR_UNATTRIBUTABLE_FEE');
 requireCondition(r.economy_id===binding.economy_id&&r.network===binding.network&&r.genesis_hash===binding.genesis_hash&&r.mint_address===binding.mint_address,'FEE_IDENTITY_MISMATCH');
 requireCondition(Number.isSafeInteger(r.slot)&&r.slot>=binding.launch_slot&&Number.isSafeInteger(r.event_index)&&r.event_index>=0,'INVALID_FEE_COORDINATES');
}
function requireReceiptAmounts(receipt:FinalizedFeeReceipt):void{
 const received=lamports(receipt.eligible_received_lamports),platform=lamports(receipt.platform_received_lamports),distributed=lamports(receipt.source_distributed_lamports),dust=lamports(receipt.source_dust_lamports);
 requireCondition(platform<=received&&received+dust===distributed,'INCONSISTENT_FEE_AMOUNTS');
}
export function validateBinding(binding:unknown,{zeroWidth='refuse'}:{zeroWidth?:'refuse'|'visible'|'stored'}={}):EconomyBinding{
 onlyFields(binding as object,['economy_id','agent_id','owner_id','launch_intent_id','network','genesis_hash','mint_address','creator_public_key','launch_signature','launch_slot'],'INVALID_ECONOMY_BINDING');
 const b=binding as EconomyBinding;
 for(const field of ['economy_id','agent_id','owner_id','launch_intent_id','genesis_hash','launch_signature'] as const)validateText(b[field],160,'INVALID_ECONOMY_BINDING',{zeroWidth});
 requireCondition((b.network==='mainnet-beta'||b.network==='devnet')&&Number.isSafeInteger(b.launch_slot)&&b.launch_slot>=0,'INVALID_ECONOMY_BINDING');
 publicKey(b.mint_address);publicKey(b.creator_public_key);
 return b;
}
function isDeeplyFrozen(value:unknown,seen=new Set<object>()):boolean{
 if(value===null||typeof value!=='object')return true;
 if(seen.has(value))return true;
 if(!Object.isFrozen(value))return false;
 seen.add(value);
 for(const key of Object.keys(value)){
  const desc=Object.getOwnPropertyDescriptor(value,key);
  if(!desc||!('value' in desc)||!isDeeplyFrozen(desc.value,seen))return false;
 }
 return true;
}
function isNormalizedLedger(ledger:EconomyLedger):boolean{
 const keys=Object.keys(ledger);
 return keys.length===3&&keys.includes('binding')&&keys.includes('policy')&&keys.includes('receipts')&&isDeeplyFrozen(ledger);
}
interface ValidatedLedgerSnapshot{
 binding:EconomyBinding;
 storedPolicy:EconomyPolicy;
 normalizedPolicy:Readonly<EconomyPolicy>;
 receipts:FinalizedFeeReceipt[];
}
function requireLedger(ledger:unknown):ValidatedLedgerSnapshot{
 requireCondition(ledger!==null&&typeof ledger==='object'&&!Array.isArray(ledger),'INVALID_ECONOMY_LEDGER');
 const candidate=ledger as EconomyLedger;
 let rawBinding:unknown,rawPolicy:unknown,rawReceipts:unknown;
 try{rawBinding=candidate.binding;rawPolicy=candidate.policy;rawReceipts=candidate.receipts;}
 catch{throw new LaunchError('INVALID_ECONOMY_LEDGER');}
 requireCondition(Array.isArray(rawReceipts)&&rawBinding!==null&&typeof rawBinding==='object'&&!Array.isArray(rawBinding)&&rawPolicy!==null&&typeof rawPolicy==='object'&&!Array.isArray(rawPolicy),'INVALID_ECONOMY_LEDGER');
 // Stored ids are read with the rule their writer applied: a binding or
 // policy written before #1048 may hold U+200B/U+2060/U+FEFF in its ids, and
 // one such id must not make the whole ledger unreadable. New bindings and
 // policies are still checked strictly in createEconomyLedger/registerEconomy.
 const binding=validateBinding(cloneStructured(rawBinding,'INVALID_ECONOMY_BINDING'),{zeroWidth:'stored'});
 // The stored policy is read the way createEconomyLedger read it: the same compatibility reader and
 // the same economy and owner. A host may replace it with a later version, so the block reasons
 // (revocation, approval, basis) are not re-applied; reconcileEconomyFee matches a new receipt to its version.
 // Writers before #101 checked platform_recipient only when truthy and stored '' (or another falsy value)
 // for "no recipient". This read-only copy reads that as null; createEconomyPolicy still refuses it.
 const stored=snapshotOwnEnumerableObject(rawPolicy,'INVALID_ECONOMY_POLICY','INVALID_ECONOMY_LEDGER') as EconomyPolicy;
 const policy=normalizeEconomyPolicy(stored.platform_recipient!=null&&!stored.platform_recipient?{...stored,platform_recipient:null}:stored,{zeroWidth:'stored'});
 requireCondition(policy.economy_id===binding.economy_id&&policy.owner_id===binding.owner_id,'POLICY_IDENTITY_MISMATCH');
 // A reloaded ledger is counted or extended only when every stored receipt still
 // passes the admission rule the writer applied under this binding, and no
 // receipt ID or source coordinate repeats. The writer has enforced that rule
 // since its first release, so a ledger it wrote is never refused; one it would
 // have refused is reported as the invalid ledger it is. A stored receipt keeps
 // the policy version it was admitted under: only a new receipt is compared with
 // the policy now in force, so a version change leaves earlier receipts readable.
 const receipts=cloneStructured(rawReceipts,'INVALID_ECONOMY_LEDGER') as FinalizedFeeReceipt[];
 const ids=new Set<string>(),sources=new Set<string>();
 for(const receipt of receipts){
  try{requireReceiptRecord(receipt,binding,{zeroWidth:'stored'});requireReceiptAmounts(receipt);}
  catch(error){
   if(error instanceof LaunchError)throw new LaunchError('INVALID_ECONOMY_LEDGER');
   throw error;
  }
  const source=sourceCoordinate(receipt);
  requireCondition(Number.isSafeInteger(receipt.policy_version)&&receipt.policy_version>0&&!ids.has(receipt.receipt_id)&&!sources.has(source),'INVALID_ECONOMY_LEDGER');
  ids.add(receipt.receipt_id);sources.add(source);
 }
 return {binding,storedPolicy:stored,normalizedPolicy:policy,receipts};
}
export function createEconomyLedger(binding:EconomyBinding,policy:EconomyPolicy):Readonly<EconomyLedger>{
 const snapshotBinding=validateBinding(cloneStructured(binding,'INVALID_ECONOMY_BINDING'));
 const normalizedPolicy=normalizeEconomyPolicy(policy);
 requireCondition(policyBlockReason(snapshotBinding,normalizedPolicy)===null,'INACTIVE_ECONOMY_POLICY');
 return frozen({binding:snapshotBinding,policy:cloneStructured(normalizedPolicy,'INVALID_ECONOMY_POLICY'),receipts:[]});
}
/** Only server-verified source receipts belong here. Durable atomic uniqueness remains a backend responsibility. */
export function reconcileEconomyFee(ledger:EconomyLedger,receipt:FinalizedFeeReceipt):Readonly<EconomyLedger>{
 const alreadyNormalized=ledger!==null&&typeof ledger==='object'&&!Array.isArray(ledger)&&isNormalizedLedger(ledger);
 const snapshot=requireLedger(ledger);
 const candidateReceipt=cloneStructured(receipt,'UNKNOWN_FEE_RECEIPT_FIELD');
 requireReceiptRecord(candidateReceipt,snapshot.binding);
 const distribution=(r:FinalizedFeeReceipt)=>{const {receipt_id:_id,event_index:_index,policy_version:_version,...rest}=r;return rest;};
 // A receipt already admitted under an earlier policy version replays
 // idempotently: only a new receipt is compared with the policy now in force.
 // Re-verification stamps the policy version now in force (receipt_id embeds
 // only network, signature and event_index), so the same distribution
 // re-observed at the same coordinate under a later version differs from the
 // stored receipt in policy_version alone. That is the replay the
 // same-signature check below already accepts when the coordinate shifted;
 // at the stored coordinate it must replay too, not conflict. Any other
 // difference at the stored receipt_id stays the conflict it has always been.
 const previous=snapshot.receipts.find(item=>item.receipt_id===candidateReceipt.receipt_id);
 if(previous){
  requireCondition(previous.event_index===candidateReceipt.event_index&&Number.isSafeInteger(candidateReceipt.policy_version)&&candidateReceipt.policy_version>0&&canonicalJson(distribution(previous))===canonicalJson(distribution(candidateReceipt)),'FEE_RECEIPT_CONFLICT');
  return alreadyNormalized?ledger:frozen({binding:snapshot.binding,policy:snapshot.storedPolicy,receipts:snapshot.receipts.map(item=>frozen(item))});
 }
 // verifyEconomyFeeReceipt admits exactly one distribution event per
 // transaction, so a signature is one distribution however the flattened
 // inner-instruction list positions that event: a provider reporting more
 // inner instructions before it (the graduated transfer leg) shifts
 // event_index and the receipt_id embedding it, and keying replay on either
 // would count the same lamports twice. A same-signature candidate that is
 // the stored distribution apart from those coordinates (and the policy
 // version it was re-verified under) replays idempotently; any other
 // same-signature claim is already accounted. Stored ledgers keep the old
 // coordinate rule in requireLedger, so a ledger written before this check
 // stays readable instead of becoming invalid.
 const sameSignature=snapshot.receipts.find(item=>item.network===candidateReceipt.network&&item.transaction_signature===candidateReceipt.transaction_signature);
 if(sameSignature){
  // At the stored coordinate a different receipt_id stays the conflict it
  // has always been; only a shifted coordinate can be the same distribution
  // re-observed, and only when every other field still matches.
  requireCondition(sameSignature.event_index!==candidateReceipt.event_index&&canonicalJson(distribution(sameSignature))===canonicalJson(distribution(candidateReceipt)),'FEE_SOURCE_ALREADY_ACCOUNTED');
  return alreadyNormalized?ledger:frozen({binding:snapshot.binding,policy:snapshot.storedPolicy,receipts:snapshot.receipts.map(item=>frozen(item))});
 }
 requireCondition(candidateReceipt.policy_version===snapshot.normalizedPolicy.version,'FEE_IDENTITY_MISMATCH');
 requireReceiptAmounts(candidateReceipt);
 requireCondition(!snapshot.receipts.some(item=>sourceCoordinate(item)===sourceCoordinate(candidateReceipt)),'FEE_SOURCE_ALREADY_ACCOUNTED');
 return frozen({binding:snapshot.binding,policy:snapshot.storedPolicy,receipts:[...snapshot.receipts.map(item=>frozen(item)),frozen(candidateReceipt)]});
}
export function economyTreasuryReport(ledger:EconomyLedger,audit:readonly EvaluatedEconomyProposal[]):Readonly<EconomyTreasuryReport>{
 const {binding,normalizedPolicy,receipts}=requireLedger(ledger);
 requireCondition(Array.isArray(audit),'INVALID_PROPOSAL_AUDIT');
 const auditSnapshot=cloneStructured(audit,'INVALID_PROPOSAL_AUDIT');
 requireCondition(normalizedPolicy.platform_share_bps===2000,'INVALID_PLATFORM_SHARE');
 let eligible=0n,received=0n,sourceDust=0n;
 // requireLedger has admitted every stored receipt, so these amounts are complete and consistent.
 for(const r of receipts){eligible+=lamports(r.eligible_received_lamports);received+=lamports(r.platform_received_lamports);sourceDust+=lamports(r.source_dust_lamports);}
 const scaled=eligible*BigInt(normalizedPolicy.platform_share_bps),entitlement=scaled/10000n,difference=entitlement-received;
 // The counts below are read from the stored audit list, so it gets the same
 // stored-entry validation evaluate/record apply: a duplicated
 // proposal_id would be counted twice, and a malformed entry (for example a
 // blocked row claiming can_sign) would be counted as a real proposal.
 // Legacy blocked entries stay readable exactly as they do there.
 for(let i=0;i<auditSnapshot.length;i++){requireCondition(i in auditSnapshot,'INVALID_PROPOSAL_AUDIT');requireStoredAuditEntry(auditSnapshot[i],{binding,policy:normalizedPolicy});}requireUniqueProposalIds(auditSnapshot);
 const proposals=auditSnapshot.filter(item=>item.proposal.economy_id===binding.economy_id);
 return frozen({economy_id:binding.economy_id,agent_id:binding.agent_id,owner_id:binding.owner_id,network:binding.network,mint_address:binding.mint_address,fee_basis:normalizedPolicy.fee_basis,platform_share_bps:2000,receipt_count:receipts.length,eligible_received_lamports:amount(eligible),platform_entitlement_lamports:amount(entitlement),platform_received_lamports:amount(received),platform_outstanding_lamports:amount(difference>0n?difference:0n),platform_overpaid_lamports:amount(difference<0n?-difference:0n),remaining_received_lamports:amount(eligible-received),fractional_entitlement_numerator:amount(scaled%10000n),fractional_entitlement_denominator:10000,source_dust_lamports:amount(sourceDust),remaining_allocation:'owner_policy_only',proposal_count:proposals.length,blocked_proposal_count:proposals.filter(item=>item.status==='blocked').length,execution_mode:'human_review_only'});
}
