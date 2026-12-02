import {LaunchError,canonicalJson,requireCondition,validateText} from '../metadata.js';
import {amount,lamports,frozen,policyBlockReason,normalizeEconomyPolicy,onlyFields,publicKey} from './policy.js';
import type {EconomyBinding,EconomyPolicy,EconomyLedger,FinalizedFeeReceipt,EvaluatedEconomyProposal,EconomyTreasuryReport} from './types.js';
const RECEIPT_FIELDS=['receipt_id','economy_id','network','genesis_hash','mint_address','transaction_signature','slot','event_index','status','source','fee_basis','eligible_received_lamports','platform_received_lamports','source_distributed_lamports','source_dust_lamports','policy_version'];
const sourceCoordinate=(receipt:Pick<FinalizedFeeReceipt,'network'|'transaction_signature'|'event_index'>):string=>`${receipt.network}\n${receipt.transaction_signature}\n${receipt.event_index}`;
/** What makes a receipt a finalized, attributable fee of this binding. Reads no other receipt. */
function requireReceiptRecord(receipt:unknown,binding:EconomyBinding):asserts receipt is FinalizedFeeReceipt{
 onlyFields(receipt as object,RECEIPT_FIELDS,'UNKNOWN_FEE_RECEIPT_FIELD');
 const r=receipt as FinalizedFeeReceipt;
 validateText(r.receipt_id,300,'INVALID_RECEIPT_ID');validateText(r.transaction_signature,160,'INVALID_RECEIPT_SIGNATURE');
 requireCondition(r.status==='finalized'&&r.source==='pump_shared_creator_distribution'&&r.fee_basis==='creator_fees_received','UNVERIFIED_OR_UNATTRIBUTABLE_FEE');
 requireCondition(r.economy_id===binding.economy_id&&r.network===binding.network&&r.genesis_hash===binding.genesis_hash&&r.mint_address===binding.mint_address,'FEE_IDENTITY_MISMATCH');
 requireCondition(Number.isSafeInteger(r.slot)&&r.slot>=binding.launch_slot&&Number.isSafeInteger(r.event_index)&&r.event_index>=0,'INVALID_FEE_COORDINATES');
}
function requireReceiptAmounts(receipt:FinalizedFeeReceipt):void{
 const received=lamports(receipt.eligible_received_lamports),platform=lamports(receipt.platform_received_lamports),distributed=lamports(receipt.source_distributed_lamports),dust=lamports(receipt.source_dust_lamports);
 requireCondition(platform<=received&&received+dust===distributed,'INCONSISTENT_FEE_AMOUNTS');
}
export function validateBinding(binding:unknown):EconomyBinding{
 onlyFields(binding as object,['economy_id','agent_id','owner_id','launch_intent_id','network','genesis_hash','mint_address','creator_public_key','launch_signature','launch_slot'],'INVALID_ECONOMY_BINDING');
 const b=binding as EconomyBinding;
 for(const field of ['economy_id','agent_id','owner_id','launch_intent_id','genesis_hash','launch_signature'] as const)validateText(b[field],160,'INVALID_ECONOMY_BINDING');
 requireCondition((b.network==='mainnet-beta'||b.network==='devnet')&&Number.isSafeInteger(b.launch_slot)&&b.launch_slot>=0,'INVALID_ECONOMY_BINDING');
 publicKey(b.mint_address);publicKey(b.creator_public_key);
 return b;
}
function isDeeplyFrozen(value:unknown,seen=new Set<object>()):boolean{
 if(value===null||typeof value!=='object')return true;
 if(seen.has(value))return true;
 if(!Object.isFrozen(value))return false;
 seen.add(value);
 return Object.values(value).every(item=>isDeeplyFrozen(item,seen));
}
function isNormalizedLedger(ledger:EconomyLedger):boolean{
 const keys=Object.keys(ledger);
 return keys.length===3&&keys.includes('binding')&&keys.includes('policy')&&keys.includes('receipts')&&isDeeplyFrozen(ledger);
}
function requireLedger(ledger:unknown):asserts ledger is EconomyLedger{
 requireCondition(ledger!==null&&typeof ledger==='object'&&!Array.isArray(ledger),'INVALID_ECONOMY_LEDGER');
 const candidate=ledger as EconomyLedger;
 requireCondition(Array.isArray(candidate.receipts)&&candidate.binding!==null&&typeof candidate.binding==='object'&&!Array.isArray(candidate.binding)&&candidate.policy!==null&&typeof candidate.policy==='object'&&!Array.isArray(candidate.policy),'INVALID_ECONOMY_LEDGER');
 validateBinding(candidate.binding);
 // The stored policy is read the way createEconomyLedger read it: the same compatibility reader and
 // the same economy and owner. A host may replace it with a later version, so the block reasons
 // (revocation, approval, basis) are not re-applied; reconcileEconomyFee matches a new receipt to its version.
 // Writers before #101 checked platform_recipient only when truthy and stored '' (or another falsy value)
 // for "no recipient". This read-only copy reads that as null; createEconomyPolicy still refuses it.
 const stored=candidate.policy as EconomyPolicy;
 const policy=normalizeEconomyPolicy(stored.platform_recipient!=null&&!stored.platform_recipient?{...stored,platform_recipient:null}:stored);
 requireCondition(policy.economy_id===candidate.binding.economy_id&&policy.owner_id===candidate.binding.owner_id,'POLICY_IDENTITY_MISMATCH');
 // A reloaded ledger is counted or extended only when every stored receipt still
 // passes the admission rule the writer applied under this binding, and no
 // receipt ID or source coordinate repeats. The writer has enforced that rule
 // since its first release, so a ledger it wrote is never refused; one it would
 // have refused is reported as the invalid ledger it is. A stored receipt keeps
 // the policy version it was admitted under: only a new receipt is compared with
 // the policy now in force, so a version change leaves earlier receipts readable.
 const ids=new Set<string>(),sources=new Set<string>();
 for(const receipt of candidate.receipts){
  try{requireReceiptRecord(receipt,candidate.binding);requireReceiptAmounts(receipt);}
  catch(error){
   if(error instanceof LaunchError)throw new LaunchError('INVALID_ECONOMY_LEDGER');
   throw error;
  }
  const source=sourceCoordinate(receipt);
  requireCondition(Number.isSafeInteger(receipt.policy_version)&&receipt.policy_version>0&&!ids.has(receipt.receipt_id)&&!sources.has(source),'INVALID_ECONOMY_LEDGER');
  ids.add(receipt.receipt_id);sources.add(source);
 }
}
export function createEconomyLedger(binding:EconomyBinding,policy:EconomyPolicy):Readonly<EconomyLedger>{
 validateBinding(binding);
 policy=normalizeEconomyPolicy(policy);requireCondition(policyBlockReason(binding,policy)===null,'INACTIVE_ECONOMY_POLICY');
 return frozen({binding:structuredClone(binding),policy:structuredClone(policy),receipts:[]});
}
/** Only server-verified source receipts belong here. Durable atomic uniqueness remains a backend responsibility. */
export function reconcileEconomyFee(ledger:EconomyLedger,receipt:FinalizedFeeReceipt):Readonly<EconomyLedger>{
 requireLedger(ledger);
 requireReceiptRecord(receipt,ledger.binding);
 // A receipt already admitted under an earlier policy version replays
 // idempotently: only a new receipt is compared with the policy now in force.
 const previous=ledger.receipts.find(item=>item.receipt_id===receipt.receipt_id);
 if(previous){
  requireCondition(canonicalJson(previous)===canonicalJson(receipt),'FEE_RECEIPT_CONFLICT');
  return isNormalizedLedger(ledger)?ledger:frozen({binding:structuredClone(ledger.binding),policy:structuredClone(ledger.policy),receipts:ledger.receipts.map(item=>frozen(structuredClone(item)))});
 }
 requireCondition(receipt.policy_version===ledger.policy.version,'FEE_IDENTITY_MISMATCH');
 requireReceiptAmounts(receipt);
 requireCondition(!ledger.receipts.some(item=>sourceCoordinate(item)===sourceCoordinate(receipt)),'FEE_SOURCE_ALREADY_ACCOUNTED');
 return frozen({binding:structuredClone(ledger.binding),policy:structuredClone(ledger.policy),receipts:[...ledger.receipts.map(item=>frozen(structuredClone(item))),frozen(structuredClone(receipt))]});
}
export function economyTreasuryReport(ledger:EconomyLedger,audit:readonly EvaluatedEconomyProposal[]):Readonly<EconomyTreasuryReport>{
 requireLedger(ledger);
 requireCondition(Array.isArray(audit),'INVALID_PROPOSAL_AUDIT');
 requireCondition(ledger.policy.platform_share_bps===2000,'INVALID_PLATFORM_SHARE');
 let eligible=0n,received=0n,sourceDust=0n;
 // requireLedger has admitted every stored receipt, so these amounts are complete and consistent.
 for(const r of ledger.receipts){eligible+=lamports(r.eligible_received_lamports);received+=lamports(r.platform_received_lamports);sourceDust+=lamports(r.source_dust_lamports);}
 const scaled=eligible*BigInt(ledger.policy.platform_share_bps),entitlement=scaled/10000n,difference=entitlement-received;
 const proposals=audit.filter(item=>item!==null&&typeof item==='object'&&item.proposal!==null&&typeof item.proposal==='object'&&item.proposal.economy_id===ledger.binding.economy_id);
 return frozen({economy_id:ledger.binding.economy_id,agent_id:ledger.binding.agent_id,owner_id:ledger.binding.owner_id,network:ledger.binding.network,mint_address:ledger.binding.mint_address,fee_basis:ledger.policy.fee_basis,platform_share_bps:2000,receipt_count:ledger.receipts.length,eligible_received_lamports:amount(eligible),platform_entitlement_lamports:amount(entitlement),platform_received_lamports:amount(received),platform_outstanding_lamports:amount(difference>0n?difference:0n),platform_overpaid_lamports:amount(difference<0n?-difference:0n),remaining_received_lamports:amount(eligible-received),fractional_entitlement_numerator:amount(scaled%10000n),fractional_entitlement_denominator:10000,source_dust_lamports:amount(sourceDust),remaining_allocation:'owner_policy_only',proposal_count:proposals.length,blocked_proposal_count:proposals.filter(item=>item.status==='blocked').length,execution_mode:'human_review_only'});
}
