import {PublicKey} from '@solana/web3.js';
import {LaunchError,cloneStructured,canonicalJson,requireCondition,validateText} from '../metadata.js';
import type {VerifiedReceipt,Lamports} from '../types.js';
import type {EconomyAssociationInput,EconomyBinding,EconomyPolicyInput,EconomyPolicy,EconomyProposal,EvaluatedEconomyProposal,FeeRecipient} from './types.js';
const actions=['report','propose_fee_claim','propose_fee_setup','propose_treasury_spend'];
export function onlyFields(value:object,fields:readonly string[],code:string):void{requireCondition(value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>fields.includes(key)),code);}
export function lamports(value:unknown):bigint {requireCondition(typeof value==='string'&&/^(0|[1-9][0-9]*)$/.test(value)&&value.length<=80,'INVALID_LAMPORT_AMOUNT');return BigInt(value);}
export function amount(value:bigint):Lamports{return String(value) as Lamports;}
export function publicKey(value:string):string {requireCondition(typeof value==='string','INVALID_PUBLIC_KEY');let key:PublicKey;try{key=new PublicKey(value);}catch{throw new LaunchError('INVALID_PUBLIC_KEY');}requireCondition(key.toBase58()===value&&!key.equals(PublicKey.default),'INVALID_PUBLIC_KEY');return value;}
export function frozen<T>(value:T):T {if(value!==null&&typeof value==='object'){for(const item of Object.values(value))frozen(item);Object.freeze(value);}return value;}
/** Caller supplies authenticated agent/owner and a server-verified launch; persist uniqueness atomically. */
export function registerEconomy(existing:readonly Readonly<EconomyBinding>[],input:EconomyAssociationInput,launch:VerifiedReceipt):Readonly<EconomyBinding>{
 requireCondition(Array.isArray(existing),'INVALID_ECONOMY_LIST');
 for(let i=0;i<existing.length;i++){
  requireCondition(i in existing,'INVALID_ECONOMY_LIST');
  const item=existing[i];
  requireCondition(item!==null&&typeof item==='object'&&!Array.isArray(item)&&typeof item.economy_id==='string'&&typeof item.agent_id==='string'&&typeof item.network==='string'&&typeof item.mint_address==='string','INVALID_ECONOMY_LIST');
 }
 onlyFields(input,['economy_id','agent_id','owner_id','launch_intent_id'],'UNKNOWN_ASSOCIATION_FIELD');
 for(const field of ['economy_id','agent_id','owner_id','launch_intent_id'] as const)validateText(input[field],160,'INVALID_ECONOMY_ID');
 requireCondition(launch!==null&&typeof launch==='object'&&!Array.isArray(launch),'INVALID_LAUNCH_RECEIPT');
 requireCondition(launch.status==='finalized','UNFINALIZED_LAUNCH');requireCondition(input.launch_intent_id===launch.intent_id,'LAUNCH_INTENT_MISMATCH');
 requireCondition(Number.isSafeInteger(launch.slot)&&launch.slot>=0,'INVALID_LAUNCH_SLOT');publicKey(launch.mint_address);publicKey(launch.creator_public_key);
 requireCondition(['mainnet-beta','devnet'].includes(launch.network),'INVALID_LAUNCH_RECEIPT');
 validateText(launch.genesis_hash,160,'INVALID_LAUNCH_RECEIPT');
 validateText(launch.transaction_signature,160,'INVALID_LAUNCH_RECEIPT');
 const binding:EconomyBinding={...input,network:launch.network,genesis_hash:launch.genesis_hash,mint_address:launch.mint_address,creator_public_key:launch.creator_public_key,launch_signature:launch.transaction_signature,launch_slot:launch.slot};
 const conflicts=existing.filter(item=>item.economy_id===input.economy_id||item.agent_id===input.agent_id||(item.network===launch.network&&item.mint_address===launch.mint_address));
 if(conflicts.length){requireCondition(conflicts.length===1&&canonicalJson(conflicts[0])===canonicalJson(binding),'ECONOMY_ASSOCIATION_CONFLICT');return conflicts[0]!;}
 return frozen(binding);
}
export function validateRecipients(recipients:readonly FeeRecipient[],expectedTotal?:number):void {
 requireCondition(Array.isArray(recipients),'INVALID_RECIPIENTS');requireCondition(recipients.length<=10,'TOO_MANY_RECIPIENTS');const seen=new Set<string>();let sum=0;
 for(const recipient of recipients){onlyFields(recipient,['address','share_bps'],'UNKNOWN_RECIPIENT_FIELD');publicKey(recipient.address);requireCondition(!seen.has(recipient.address),'DUPLICATE_RECIPIENT');seen.add(recipient.address);requireCondition(Number.isSafeInteger(recipient.share_bps)&&recipient.share_bps>0&&recipient.share_bps<=10000,'INVALID_RECIPIENT_SHARE');sum+=recipient.share_bps;}
 if(expectedTotal!==undefined)requireCondition(sum===expectedTotal,'INCOMPLETE_RECIPIENT_ALLOCATION');
}
/** Internal compatibility reader: retain structural checks without imposing a new write invariant on stored policies. */
export function normalizeEconomyPolicy(input:EconomyPolicyInput,{zeroWidth='refuse'}:{zeroWidth?:'refuse'|'visible'|'stored'}={}):Readonly<EconomyPolicy>{
 onlyFields(input,['economy_id','owner_id','version','fee_basis','basis_confirmed','approval_status','platform_recipient','other_recipients','allowed_actions','max_proposal_lamports','max_reserved_lamports','revoked','platform_share_bps','execution_mode'],'UNKNOWN_POLICY_FIELD');
 const supplied=input as EconomyPolicy;requireCondition(supplied.platform_share_bps===undefined||supplied.platform_share_bps===2000,'INVALID_PLATFORM_SHARE');requireCondition(supplied.execution_mode===undefined||supplied.execution_mode==='human_review_only','INVALID_EXECUTION_MODE');
 validateText(input.economy_id,160,'INVALID_ECONOMY_ID',{zeroWidth});validateText(input.owner_id,160,'INVALID_OWNER_ID',{zeroWidth});requireCondition(Number.isSafeInteger(input.version)&&input.version>0,'INVALID_POLICY_VERSION');
 const rawActions=input.allowed_actions??['report'];requireCondition(Array.isArray(rawActions),'INVALID_ALLOWED_ACTIONS');
 const policy:EconomyPolicy={...cloneStructured(input,'INVALID_ECONOMY_POLICY'),fee_basis:input.fee_basis??'creator_fees_received',basis_confirmed:input.basis_confirmed??false,approval_status:input.approval_status??'proposed',platform_recipient:input.platform_recipient??null,other_recipients:cloneStructured(input.other_recipients??[],'INVALID_ECONOMY_POLICY'),allowed_actions:[...rawActions],max_proposal_lamports:input.max_proposal_lamports??'0',max_reserved_lamports:input.max_reserved_lamports??'0',revoked:input.revoked??false,platform_share_bps:2000,execution_mode:'human_review_only'};
 requireCondition(['creator_fees_received','total_trading_fees'].includes(policy.fee_basis),'INVALID_FEE_BASIS');requireCondition(['proposed','owner_approved'].includes(policy.approval_status),'INVALID_POLICY_APPROVAL');requireCondition(typeof policy.revoked==='boolean'&&typeof policy.basis_confirmed==='boolean','INVALID_POLICY_FLAGS');
 if(policy.platform_recipient!==null)publicKey(policy.platform_recipient);validateRecipients(policy.other_recipients);
 requireCondition(!policy.other_recipients.some(recipient=>recipient.address===policy.platform_recipient),'DUPLICATE_RECIPIENT');
 requireCondition(policy.allowed_actions.every(action=>actions.includes(action))&&new Set(policy.allowed_actions).size===policy.allowed_actions.length,'INVALID_ALLOWED_ACTIONS');
 requireCondition(lamports(policy.max_proposal_lamports)<=lamports(policy.max_reserved_lamports),'INVALID_POLICY_BUDGET');
 return frozen(policy);
}
/** New fee-capable policies must name a full distribution before they can be stored. */
export function createEconomyPolicy(input:EconomyPolicyInput):Readonly<EconomyPolicy>{
 const policy=normalizeEconomyPolicy(input);
 requireCondition(policy.platform_recipient===null||policy.other_recipients.length<10,'TOO_MANY_RECIPIENTS');
 requireCondition(policy.other_recipients.reduce((sum,recipient)=>sum+recipient.share_bps,0)<=10000,'INVALID_RECIPIENT_SHARE');
 if(policy.allowed_actions.some(action=>action==='propose_fee_setup'||action==='propose_fee_claim')){
  requireCondition(policy.platform_recipient!==null,'PLATFORM_RECIPIENT_REQUIRED');
  validateRecipients([{address:policy.platform_recipient,share_bps:policy.platform_share_bps},...policy.other_recipients],10000);
 }else if(policy.platform_recipient!==null){
  requireCondition(policy.platform_share_bps+policy.other_recipients.reduce((sum,recipient)=>sum+recipient.share_bps,0)<=10000,'INVALID_RECIPIENT_SHARE');
 }
 return policy;
}
export function policyBlockReason(binding:EconomyBinding,policy:EconomyPolicy):string|null {
 if(binding.economy_id!==policy.economy_id||binding.owner_id!==policy.owner_id)return 'POLICY_IDENTITY_MISMATCH';
 if(policy.revoked)return 'POLICY_REVOKED';if(policy.approval_status!=='owner_approved')return 'OWNER_APPROVAL_REQUIRED';
 if(!policy.basis_confirmed)return 'FEE_BASIS_CONFIRMATION_REQUIRED';if(policy.fee_basis!=='creator_fees_received')return 'UNSUPPORTED_FEE_BASIS';return null;
}
/** Stored audit entries come from recordEconomyProposal. Evaluating re-reads that stored list, so a
 * corrupted or forged entry must fail closed with a typed error instead of crashing with a raw
 * TypeError or silently undercounting the reserved budget. Recording appends to the same list, so it
 * runs the same check before it searches the list or copies it forward. Only eligible_human_review entries reach
 * the reserved sum, so only their proposal is checked field by field; a blocked entry is never
 * counted and stays readable even when a writer before #165 stored it without validation. When
 * evaluating, the caller also passes the normalized binding and policy: an eligible entry that
 * reaches this policy's reserved sum (same economy and policy version) must be one this policy
 * could have produced — an action outside allowed_actions, or a request above
 * max_proposal_lamports, is forged. Entries from another economy or policy version belong to a
 * different policy and are not judged against this one. */
function requireStoredAuditEntry(item:unknown,context?:{binding:EconomyBinding;policy:EconomyPolicy}):void{
 onlyFields(item as object,['proposal','status','reason','can_sign','can_execute'],'INVALID_PROPOSAL_AUDIT');
 const entry=item as EvaluatedEconomyProposal;
 requireCondition(entry.can_sign===false&&entry.can_execute===false&&(entry.status==='blocked'||entry.status==='eligible_human_review'),'INVALID_PROPOSAL_AUDIT');
 // Stored text is read with the rule its writer applied: entries written
 // before #1048 may hold U+200B/U+2060/U+FEFF, and entries written before
 // #614 a lone surrogate, in any text field; one such entry must not make
 // the whole ledger unreadable. New proposals are
 // still checked strictly in evaluateEconomyProposal/recordEconomyProposal.
 validateText(entry.reason,160,'INVALID_PROPOSAL_AUDIT',{zeroWidth:'stored',allowLoneSurrogate:true});
 requireCondition(entry.proposal!==null&&typeof entry.proposal==='object'&&!Array.isArray(entry.proposal),'INVALID_PROPOSAL_AUDIT');
 if(entry.status!=='eligible_human_review')return;
 onlyFields(entry.proposal,['proposal_id','agent_id','owner_id','economy_id','policy_version','action','requested_lamports','reason'],'INVALID_PROPOSAL_AUDIT');
 for(const field of ['proposal_id','agent_id','owner_id','economy_id','action'] as const)validateText(entry.proposal[field],160,'INVALID_PROPOSAL_AUDIT',{zeroWidth:'stored',allowLoneSurrogate:true});
 requireCondition(Number.isSafeInteger(entry.proposal.policy_version)&&entry.proposal.policy_version>0,'INVALID_PROPOSAL_AUDIT');
 validateText(entry.proposal.reason,2000,'INVALID_PROPOSAL_AUDIT',{zeroWidth:'stored',allowLoneSurrogate:true});
 let requested:bigint;
 try{requested=lamports(entry.proposal.requested_lamports);}catch{throw new LaunchError('INVALID_PROPOSAL_AUDIT');}
 // The writer only ever produces eligible entries for a real action, and a
 // report never requests spend; a stored eligible entry that breaks either
 // invariant is forged, and counting its request toward the reserved budget
 // would let one corrupt row veto legitimate proposals.
 requireCondition(actions.includes(entry.proposal.action),'INVALID_PROPOSAL_AUDIT');
 requireCondition(entry.proposal.action!=='report'||requested===0n,'INVALID_PROPOSAL_AUDIT');
 // The writer only ever marks a proposal eligible when its action is allowed
 // and its request fits max_proposal_lamports, so a stored eligible entry
 // that reaches this policy's reserved sum and breaks either bound is forged
 // too — even when the action itself is real. Entries under another economy
 // or policy version never reach this reserved sum and are left alone.
 if(context&&entry.proposal.economy_id===context.binding.economy_id&&entry.proposal.policy_version===context.policy.version){
  requireCondition(context.policy.allowed_actions.includes(entry.proposal.action),'INVALID_PROPOSAL_AUDIT');
  requireCondition(requested<=lamports(context.policy.max_proposal_lamports),'INVALID_PROPOSAL_AUDIT');
 }
}
// recordEconomyProposal is idempotent by proposal_id, so a stored ledger can
// never hold two eligible entries for one proposal. A duplicated eligible
// entry would count its reservation twice toward the reserved budget and
// veto legitimate proposals, so it is forged/corrupt like the entries above.
function requireUniqueEligibleProposalIds(audit:readonly EvaluatedEconomyProposal[]):void{
 const seen=new Set<string>();
 for(const item of audit){
  if(item.status!=='eligible_human_review')continue;
  requireCondition(!seen.has(item.proposal.proposal_id),'INVALID_PROPOSAL_AUDIT');
  seen.add(item.proposal.proposal_id);
 }
}
export function evaluateEconomyProposal(binding:EconomyBinding,policy:EconomyPolicy,proposal:EconomyProposal,audit:readonly EvaluatedEconomyProposal[]):Readonly<EvaluatedEconomyProposal>{
 requireCondition(binding!==null&&typeof binding==='object'&&!Array.isArray(binding),'INVALID_ECONOMY_BINDING');
 requireCondition(policy!==null&&typeof policy==='object'&&!Array.isArray(policy),'INVALID_ECONOMY_POLICY');
 policy=normalizeEconomyPolicy(policy);
 requireCondition(Array.isArray(audit),'INVALID_PROPOSAL_AUDIT');
 for(let i=0;i<audit.length;i++){requireCondition(i in audit,'INVALID_PROPOSAL_AUDIT');requireStoredAuditEntry(audit[i],{binding,policy});}requireUniqueEligibleProposalIds(audit);
 onlyFields(proposal,['proposal_id','agent_id','owner_id','economy_id','policy_version','action','requested_lamports','reason'],'UNKNOWN_PROPOSAL_FIELD');
 validateText(proposal.proposal_id,160,'INVALID_PROPOSAL_ID');validateText(proposal.reason,2000,'INVALID_PROPOSAL_REASON',{zeroWidth:'visible'});const requested=lamports(proposal.requested_lamports);
 let reason=policyBlockReason(binding,policy);
 if(!reason&&(proposal.economy_id!==binding.economy_id||proposal.agent_id!==binding.agent_id||proposal.owner_id!==binding.owner_id))reason='PROPOSAL_IDENTITY_MISMATCH';
 if(!reason&&proposal.policy_version!==policy.version)reason='POLICY_VERSION_MISMATCH';
 if(!reason&&!policy.allowed_actions.includes(proposal.action))reason='ACTION_NOT_PERMITTED';
 if(!reason&&proposal.action==='report'&&requested!==0n)reason='REPORT_CANNOT_REQUEST_SPEND';
 if(!reason&&requested>lamports(policy.max_proposal_lamports))reason='PROPOSAL_BUDGET_EXCEEDED';
 const reserved=audit.filter(item=>item.status==='eligible_human_review'&&item.proposal.economy_id===binding.economy_id&&item.proposal.policy_version===policy.version&&item.proposal.proposal_id!==proposal.proposal_id).reduce((sum,item)=>sum+lamports(item.proposal.requested_lamports),0n);
 if(!reason&&reserved+requested>lamports(policy.max_reserved_lamports))reason='RESERVED_BUDGET_EXCEEDED';
 return frozen({proposal:cloneStructured(proposal,'UNKNOWN_PROPOSAL_FIELD'),status:reason?'blocked':'eligible_human_review',reason:reason??'HUMAN_REVIEW_REQUIRED',can_sign:false,can_execute:false});
}
// Any item that is not a stored entry falls through to the checks below with the codes they give.
// Every read of the item and of a stored entry is inside a try: a value that
// throws is not identical, so the item goes on to the checks below.
function isStoredEntry(audit:readonly EvaluatedEconomyProposal[],item:EvaluatedEconomyProposal):boolean{
 let encoded:string,id:unknown;
 try{encoded=canonicalJson(item);id=item.proposal.proposal_id;}catch{return false;}
 return audit.some(entry=>{
  try{return entry.proposal.proposal_id===id&&canonicalJson(entry)===encoded;}catch{return false;}
 });
}
export function recordEconomyProposal(audit:readonly EvaluatedEconomyProposal[],item:EvaluatedEconomyProposal):readonly Readonly<EvaluatedEconomyProposal>[] {
 requireCondition(Array.isArray(audit),'INVALID_PROPOSAL_AUDIT');
 for(let i=0;i<audit.length;i++){requireCondition(i in audit,'INVALID_PROPOSAL_AUDIT');requireStoredAuditEntry(audit[i]);}requireUniqueEligibleProposalIds(audit);
 onlyFields(item,['proposal','status','reason','can_sign','can_execute'],'INVALID_EVALUATED_PROPOSAL');
 requireCondition(item.can_sign===false&&item.can_execute===false&&(item.status==='blocked'||item.status==='eligible_human_review'),'INVALID_EVALUATED_PROPOSAL');
 // Saving a stored entry back unchanged is an idempotent replay. It is checked
 // before the new-item text rules, which that entry's older writer did not apply.
 if(isStoredEntry(audit,item))return audit;
 validateText(item.reason,160,'INVALID_EVALUATED_PROPOSAL');
 onlyFields(item.proposal,['proposal_id','agent_id','owner_id','economy_id','policy_version','action','requested_lamports','reason'],'UNKNOWN_PROPOSAL_FIELD');
 validateText(item.proposal.proposal_id,160,'INVALID_PROPOSAL_ID');validateText(item.proposal.agent_id,160,'INVALID_EVALUATED_PROPOSAL');validateText(item.proposal.owner_id,160,'INVALID_EVALUATED_PROPOSAL');validateText(item.proposal.economy_id,160,'INVALID_EVALUATED_PROPOSAL');requireCondition(Number.isSafeInteger(item.proposal.policy_version)&&item.proposal.policy_version>0,'INVALID_EVALUATED_PROPOSAL');validateText(item.proposal.action,160,'INVALID_EVALUATED_PROPOSAL');validateText(item.proposal.reason,2000,'INVALID_PROPOSAL_REASON',{zeroWidth:'visible'});const requested=lamports(item.proposal.requested_lamports);
 if(item.status==='eligible_human_review'){
  requireCondition(actions.includes(item.proposal.action),'INVALID_EVALUATED_PROPOSAL');
  requireCondition(item.proposal.action!=='report'||requested===0n,'INVALID_EVALUATED_PROPOSAL');
 }
 const previous=audit.find(entry=>entry.proposal.proposal_id===item.proposal.proposal_id);
 if(previous){requireCondition(canonicalJson(previous)===canonicalJson(item),'PROPOSAL_CONFLICT');return audit;}
 return frozen([...audit,frozen(structuredClone(item))]);
}
