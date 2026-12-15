import {PublicKey} from '@solana/web3.js';
import {LaunchError,cloneStructured,canonicalJson,requireCondition,validateText} from '../metadata.js';
import type {VerifiedReceipt,Lamports} from '../types.js';
import type {EconomyAssociationInput,EconomyBinding,EconomyPolicyInput,EconomyPolicy,EconomyProposal,EvaluatedEconomyProposal,FeeRecipient} from './types.js';
const actions=['report','propose_fee_claim','propose_fee_setup','propose_treasury_spend'];
// Every reason evaluateEconomyProposal pairs with status 'blocked'. An
// eligible entry carrying one of these codes contradicts its own status;
// a free-text legacy reason is not a code and stays readable as before.
// Stored-mode text may carry invisible format characters (U+200B/U+2060/
// U+FEFF and other Cf), so compare against a copy with them stripped: a
// block code padded with them renders as the code and must not evade the
// check, while a free-text legacy reason stays readable.
const blockReasons=['POLICY_IDENTITY_MISMATCH','POLICY_REVOKED','OWNER_APPROVAL_REQUIRED','FEE_BASIS_CONFIRMATION_REQUIRED','UNSUPPORTED_FEE_BASIS','PROPOSAL_IDENTITY_MISMATCH','POLICY_VERSION_MISMATCH','ACTION_NOT_PERMITTED','REPORT_CANNOT_REQUEST_SPEND','PROPOSAL_BUDGET_EXCEEDED','PROPOSAL_CONFLICT','RESERVED_BUDGET_EXCEEDED'];
const isBlockReason=(reason:string)=>blockReasons.includes(reason.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu,''));
export function onlyFields(value:object,fields:readonly string[],code:string):void{requireCondition(value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>fields.includes(key)),code);}
export function lamports(value:unknown):bigint {requireCondition(typeof value==='string'&&/^(0|[1-9][0-9]*)$/.test(value)&&value.length<=80,'INVALID_LAMPORT_AMOUNT');return BigInt(value);}
export function amount(value:bigint):Lamports{return String(value) as Lamports;}
// A 32-byte public key is at most 44 base58 characters; refuse overlong
// input by length before PublicKey base58-decodes it quadratically, as
// assertValidSignature does for signatures in receipt.ts.
export function publicKey(value:string):string {requireCondition(typeof value==='string'&&value.length<=44,'INVALID_PUBLIC_KEY');let key:PublicKey;try{key=new PublicKey(value);}catch{throw new LaunchError('INVALID_PUBLIC_KEY');}requireCondition(key.toBase58()===value&&!key.equals(PublicKey.default),'INVALID_PUBLIC_KEY');return value;}
// Visit each object once, like isDeeplyFrozen below: structuredClone
// preserves cycles and shared references, so a cyclic value reaching a
// frozen verdict (for example a cyclic proposal agent_id, which evaluates
// to a blocked identity mismatch) must not recurse until the stack
// overflows, and a doubling shared-object DAG must not be re-walked per
// reference.
export function frozen<T>(value:T,seen=new Set<object>()):T {if(value!==null&&typeof value==='object'&&!seen.has(value)){seen.add(value);for(const item of Object.values(value))frozen(item,seen);Object.freeze(value);}return value;}
function isDeeplyFrozen(value:unknown,seen=new Set<object>()):boolean{
 try{
  if(value===null||typeof value!=='object')return true;
  if(seen.has(value))return true;
  if(!Object.isFrozen(value))return false;
  seen.add(value);
  for(const key of Object.keys(value)){
   const desc=Object.getOwnPropertyDescriptor(value,key);
   if(!desc||!('value' in desc)||!isDeeplyFrozen(desc.value,seen))return false;
  }
  return true;
 }catch{return false;}
}
/** Caller supplies authenticated agent/owner and a server-verified launch; persist uniqueness atomically. */
export function registerEconomy(existing:readonly Readonly<EconomyBinding>[],input:EconomyAssociationInput,launch:VerifiedReceipt):Readonly<EconomyBinding>{
 requireCondition(Array.isArray(existing),'INVALID_ECONOMY_LIST');
 const existingSnapshot=cloneStructured(existing,'INVALID_ECONOMY_LIST');
 for(let i=0;i<existingSnapshot.length;i++){
  requireCondition(i in existingSnapshot,'INVALID_ECONOMY_LIST');
  const item=existingSnapshot[i];
  requireCondition(item!==null&&typeof item==='object'&&!Array.isArray(item)&&typeof item.economy_id==='string'&&typeof item.agent_id==='string'&&typeof item.network==='string'&&typeof item.mint_address==='string','INVALID_ECONOMY_LIST');
 }
 requireCondition(input!==null&&typeof input==='object'&&!Array.isArray(input),'UNKNOWN_ASSOCIATION_FIELD');
 const inputSnapshot=cloneStructured(input,'UNKNOWN_ASSOCIATION_FIELD');
 onlyFields(inputSnapshot,['economy_id','agent_id','owner_id','launch_intent_id'],'UNKNOWN_ASSOCIATION_FIELD');
 for(const field of ['economy_id','agent_id','owner_id','launch_intent_id'] as const)validateText(inputSnapshot[field],160,'INVALID_ECONOMY_ID');
 requireCondition(launch!==null&&typeof launch==='object'&&!Array.isArray(launch),'INVALID_LAUNCH_RECEIPT');
 const launchSnapshot=cloneStructured(launch,'INVALID_LAUNCH_RECEIPT');
 requireCondition(launchSnapshot.status==='finalized','UNFINALIZED_LAUNCH');requireCondition(inputSnapshot.launch_intent_id===launchSnapshot.intent_id,'LAUNCH_INTENT_MISMATCH');
 requireCondition(Number.isSafeInteger(launchSnapshot.slot)&&launchSnapshot.slot>=0,'INVALID_LAUNCH_SLOT');publicKey(launchSnapshot.mint_address);publicKey(launchSnapshot.creator_public_key);
 requireCondition(['mainnet-beta','devnet'].includes(launchSnapshot.network),'INVALID_LAUNCH_RECEIPT');
 validateText(launchSnapshot.genesis_hash,160,'INVALID_LAUNCH_RECEIPT');
 validateText(launchSnapshot.transaction_signature,160,'INVALID_LAUNCH_RECEIPT');
 const binding:EconomyBinding={economy_id:inputSnapshot.economy_id,agent_id:inputSnapshot.agent_id,owner_id:inputSnapshot.owner_id,launch_intent_id:inputSnapshot.launch_intent_id,network:launchSnapshot.network,genesis_hash:launchSnapshot.genesis_hash,mint_address:launchSnapshot.mint_address,creator_public_key:launchSnapshot.creator_public_key,launch_signature:launchSnapshot.transaction_signature,launch_slot:launchSnapshot.slot};
 const conflictIndices:number[]=[];
 for(let i=0;i<existingSnapshot.length;i++){
  const item=existingSnapshot[i]!;
  if(item.economy_id===inputSnapshot.economy_id||item.agent_id===inputSnapshot.agent_id||(item.network===launchSnapshot.network&&item.mint_address===launchSnapshot.mint_address))conflictIndices.push(i);
 }
 if(conflictIndices.length){
  const idx=conflictIndices[0]!;
  const conflict=existingSnapshot[idx]!;
  requireCondition(conflictIndices.length===1&&canonicalJson(conflict)===canonicalJson(binding),'ECONOMY_ASSOCIATION_CONFLICT');
  const desc=Object.getOwnPropertyDescriptor(existing,idx);
  if(desc&&'value' in desc&&desc.enumerable&&desc.value!==null&&typeof desc.value==='object'&&isDeeplyFrozen(desc.value)&&canonicalJson(desc.value)===canonicalJson(binding))return desc.value as Readonly<EconomyBinding>;
  return frozen(conflict);
 }
 return frozen(binding);
}
export function validateRecipients(recipients:readonly FeeRecipient[],expectedTotal?:number):void {
 requireCondition(Array.isArray(recipients),'INVALID_RECIPIENTS');requireCondition(recipients.length<=10,'TOO_MANY_RECIPIENTS');const seen=new Set<string>();let sum=0;
 for(const recipient of recipients){onlyFields(recipient,['address','share_bps'],'UNKNOWN_RECIPIENT_FIELD');publicKey(recipient.address);requireCondition(!seen.has(recipient.address),'DUPLICATE_RECIPIENT');seen.add(recipient.address);requireCondition(Number.isSafeInteger(recipient.share_bps)&&recipient.share_bps>0&&recipient.share_bps<=10000,'INVALID_RECIPIENT_SHARE');sum+=recipient.share_bps;}
 if(expectedTotal!==undefined)requireCondition(sum===expectedTotal,'INCOMPLETE_RECIPIENT_ALLOCATION');
}
export function snapshotOwnEnumerableObject<T>(value:T,code:string,cloneCode=code):T{
 requireCondition(value!==null&&typeof value==='object'&&!Array.isArray(value),code);
 let proto:unknown;
 let ownKeys:(string|symbol)[];
 try{proto=Object.getPrototypeOf(value);ownKeys=Reflect.ownKeys(value);}catch{throw new LaunchError(code);}
 requireCondition(proto===Object.prototype||proto===null,code);
 const materialized:Record<string,unknown>={};
 for(const key of ownKeys){
  requireCondition(typeof key==='string',code);
  let desc:PropertyDescriptor|undefined;
  try{desc=Object.getOwnPropertyDescriptor(value,key);}catch{throw new LaunchError(code);}
  requireCondition(desc!==undefined&&desc.enumerable===true&&'value' in desc,code);
  Object.defineProperty(materialized,key,{value:desc.value,enumerable:true,writable:true,configurable:true});
 }
 return cloneStructured(materialized,cloneCode) as T;
}
/** Internal compatibility reader: retain structural checks without imposing a new write invariant on stored policies. */
export function normalizeEconomyPolicy(input:EconomyPolicyInput,{zeroWidth='refuse'}:{zeroWidth?:'refuse'|'visible'|'stored'}={}):Readonly<EconomyPolicy>{
 requireCondition(input!==null&&typeof input==='object'&&!Array.isArray(input),'UNKNOWN_POLICY_FIELD');
 const raw=snapshotOwnEnumerableObject(input,'INVALID_ECONOMY_POLICY');
 onlyFields(raw,['economy_id','owner_id','version','fee_basis','basis_confirmed','approval_status','platform_recipient','other_recipients','allowed_actions','max_proposal_lamports','max_reserved_lamports','revoked','platform_share_bps','execution_mode'],'UNKNOWN_POLICY_FIELD');
 const supplied=raw as EconomyPolicy;requireCondition(supplied.platform_share_bps===undefined||supplied.platform_share_bps===2000,'INVALID_PLATFORM_SHARE');requireCondition(supplied.execution_mode===undefined||supplied.execution_mode==='human_review_only','INVALID_EXECUTION_MODE');
 validateText(raw.economy_id,160,'INVALID_ECONOMY_ID',{zeroWidth});validateText(raw.owner_id,160,'INVALID_OWNER_ID',{zeroWidth});requireCondition(Number.isSafeInteger(raw.version)&&raw.version>0,'INVALID_POLICY_VERSION');
 const rawActions=raw.allowed_actions??['report'];requireCondition(Array.isArray(rawActions),'INVALID_ALLOWED_ACTIONS');
 const policy:EconomyPolicy={...raw,fee_basis:raw.fee_basis??'creator_fees_received',basis_confirmed:raw.basis_confirmed??false,approval_status:raw.approval_status??'proposed',platform_recipient:raw.platform_recipient??null,other_recipients:raw.other_recipients??[],allowed_actions:[...rawActions],max_proposal_lamports:raw.max_proposal_lamports??'0',max_reserved_lamports:raw.max_reserved_lamports??'0',revoked:raw.revoked??false,platform_share_bps:2000,execution_mode:'human_review_only'};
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
 * runs the same check before it searches the list or copies it forward, and economyTreasuryReport
 * runs it before counting the list, so a duplicated or forged entry cannot inflate its counts. Only eligible_human_review entries reach
 * the reserved sum, so only their proposal is checked field by field; a blocked entry never
 * reaches that sum and stays readable even when a writer before #165 stored it without validation. When
 * evaluating, the caller also passes the normalized binding and policy: an eligible entry that
 * reaches this policy's reserved sum (same economy and policy version) must be one this policy
 * could have produced — an action outside allowed_actions, or a request above
 * max_proposal_lamports, is forged. Entries from another economy or policy version belong to a
 * different policy and are not judged against this one. */
export function requireStoredAuditEntry(item:unknown,context?:{binding:EconomyBinding;policy:EconomyPolicy}):void{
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
 requireCondition(!isBlockReason(entry.reason),'INVALID_PROPOSAL_AUDIT');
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
 // Identity is part of the same invariant: the writer blocks a proposal
 // whose agent_id or owner_id differs from the binding
 // (PROPOSAL_IDENTITY_MISMATCH), so an eligible entry under this economy and
 // policy version carrying a foreign agent or owner is forged as well.
 if(context&&entry.proposal.economy_id===context.binding.economy_id&&entry.proposal.policy_version===context.policy.version){
  requireCondition(context.policy.allowed_actions.includes(entry.proposal.action),'INVALID_PROPOSAL_AUDIT');
  requireCondition(requested<=lamports(context.policy.max_proposal_lamports),'INVALID_PROPOSAL_AUDIT');
  requireCondition(entry.proposal.agent_id===context.binding.agent_id&&entry.proposal.owner_id===context.binding.owner_id,'INVALID_PROPOSAL_AUDIT');
 }
}
// recordEconomyProposal is idempotent by proposal_id whatever the status, so
// a stored ledger can never hold two entries for one proposal. A duplicated
// eligible entry would count its reservation twice toward the reserved
// budget, a duplicated blocked entry inflates the treasury report's proposal
// counts, and one id in both statuses is a state the writer cannot produce:
// all are forged/corrupt like the entries above. A legacy blocked entry stored
// without proposal validation may carry no string proposal_id; it stays
// readable and simply cannot take part in this check.
export function requireUniqueProposalIds(audit:readonly EvaluatedEconomyProposal[]):void{
 const seen=new Set<string>();
 for(const item of audit){
  const id=item.proposal?.proposal_id;
  if(typeof id!=='string'||id.length===0)continue;
  requireCondition(!seen.has(id),'INVALID_PROPOSAL_AUDIT');
  seen.add(id);
 }
}
export function evaluateEconomyProposal(binding:EconomyBinding,policy:EconomyPolicy,proposal:EconomyProposal,audit:readonly EvaluatedEconomyProposal[]):Readonly<EvaluatedEconomyProposal>{
 requireCondition(binding!==null&&typeof binding==='object'&&!Array.isArray(binding),'INVALID_ECONOMY_BINDING');
 const bindingSnapshot=cloneStructured(binding,'INVALID_ECONOMY_BINDING');
 requireCondition(policy!==null&&typeof policy==='object'&&!Array.isArray(policy),'INVALID_ECONOMY_POLICY');
 // The policy is the stored one, read as requireLedger and buildUnsignedEconomyPlan read it:
 // a policy written before #1048 may hold U+200B/U+2060/U+FEFF in its ids. createEconomyPolicy stays strict.
 const normalizedPolicy=normalizeEconomyPolicy(policy,{zeroWidth:'stored'});
 requireCondition(Array.isArray(audit),'INVALID_PROPOSAL_AUDIT');
 const auditSnapshot=cloneStructured(audit,'INVALID_PROPOSAL_AUDIT');
 for(let i=0;i<auditSnapshot.length;i++){requireCondition(i in auditSnapshot,'INVALID_PROPOSAL_AUDIT');requireStoredAuditEntry(auditSnapshot[i],{binding:bindingSnapshot,policy:normalizedPolicy});}requireUniqueProposalIds(auditSnapshot);
 requireCondition(proposal!==null&&typeof proposal==='object'&&!Array.isArray(proposal),'UNKNOWN_PROPOSAL_FIELD');
 const proposalSnapshot=cloneStructured(proposal,'UNKNOWN_PROPOSAL_FIELD');
 onlyFields(proposalSnapshot,['proposal_id','agent_id','owner_id','economy_id','policy_version','action','requested_lamports','reason'],'UNKNOWN_PROPOSAL_FIELD');
 validateText(proposalSnapshot.proposal_id,160,'INVALID_PROPOSAL_ID');validateText(proposalSnapshot.reason,2000,'INVALID_PROPOSAL_REASON',{zeroWidth:'visible'});const requested=lamports(proposalSnapshot.requested_lamports);
 let reason=policyBlockReason(bindingSnapshot,normalizedPolicy);
 if(!reason&&(proposalSnapshot.economy_id!==bindingSnapshot.economy_id||proposalSnapshot.agent_id!==bindingSnapshot.agent_id||proposalSnapshot.owner_id!==bindingSnapshot.owner_id))reason='PROPOSAL_IDENTITY_MISMATCH';
 if(!reason&&proposalSnapshot.policy_version!==normalizedPolicy.version)reason='POLICY_VERSION_MISMATCH';
 if(!reason&&!normalizedPolicy.allowed_actions.includes(proposalSnapshot.action))reason='ACTION_NOT_PERMITTED';
 if(!reason&&proposalSnapshot.action==='report'&&requested!==0n)reason='REPORT_CANNOT_REQUEST_SPEND';
 if(!reason&&requested>lamports(normalizedPolicy.max_proposal_lamports))reason='PROPOSAL_BUDGET_EXCEEDED';
 // The reserved sum below excludes this proposal_id so an identical
 // re-evaluation is not double-counted. A changed proposal under a recorded
 // id is not that case: recordEconomyProposal would refuse it with
 // PROPOSAL_CONFLICT, so block it here instead of returning an eligible
 // verdict whose reserved total silently drops the recorded reservation.
 // A stored proposal that cannot be canonicalized is not identical either.
 if(!reason){
  const previous=auditSnapshot.find(item=>item.proposal.proposal_id===proposalSnapshot.proposal_id);
  if(previous){
   let identical=false;
   try{identical=canonicalJson(previous.proposal)===canonicalJson(proposalSnapshot);}catch{identical=false;}
   if(!identical)reason='PROPOSAL_CONFLICT';
  }
 }
 const reserved=auditSnapshot.filter(item=>item.status==='eligible_human_review'&&item.proposal.economy_id===bindingSnapshot.economy_id&&item.proposal.policy_version===normalizedPolicy.version&&item.proposal.proposal_id!==proposalSnapshot.proposal_id).reduce((sum,item)=>sum+lamports(item.proposal.requested_lamports),0n);
 if(!reason&&reserved+requested>lamports(normalizedPolicy.max_reserved_lamports))reason='RESERVED_BUDGET_EXCEEDED';
 // An eligible verdict is meant to be recorded, and recordEconomyProposal
 // validates agent_id before appending. The binding's agent_id is the one
 // identity field nothing here has validated (economy_id/owner_id are bound
 // to the normalized policy, action to allowed_actions, policy_version to
 // the policy version), so a proposal copying an unvalidated binding
 // agent_id (control character, lone surrogate, over 160 bytes) evaluated
 // as eligible_human_review and recording then refused that verdict. Fail
 // closed with the recording error instead, keeping the 'stored' zero-width
 // rule record applies so an economy stored before #1048 still evaluates
 // and records. A mismatched agent_id stays a blocked verdict, as pinned.
 if(!reason)validateText(proposalSnapshot.agent_id,160,'INVALID_EVALUATED_PROPOSAL',{zeroWidth:'stored'});
 return frozen({proposal:proposalSnapshot,status:reason?'blocked':'eligible_human_review',reason:reason??'HUMAN_REVIEW_REQUIRED',can_sign:false,can_execute:false});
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
 const alreadyFrozenAudit=Array.isArray(audit)&&isDeeplyFrozen(audit);
 requireCondition(Array.isArray(audit),'INVALID_PROPOSAL_AUDIT');
 const auditSnapshot=cloneStructured(audit,'INVALID_PROPOSAL_AUDIT');
 for(let i=0;i<auditSnapshot.length;i++){requireCondition(i in auditSnapshot,'INVALID_PROPOSAL_AUDIT');requireStoredAuditEntry(auditSnapshot[i]);}requireUniqueProposalIds(auditSnapshot);
 requireCondition(item!==null&&typeof item==='object'&&!Array.isArray(item),'INVALID_EVALUATED_PROPOSAL');
 const itemSnapshot=cloneStructured(item,'INVALID_EVALUATED_PROPOSAL');
 onlyFields(itemSnapshot,['proposal','status','reason','can_sign','can_execute'],'INVALID_EVALUATED_PROPOSAL');
 requireCondition(itemSnapshot.can_sign===false&&itemSnapshot.can_execute===false&&(itemSnapshot.status==='blocked'||itemSnapshot.status==='eligible_human_review'),'INVALID_EVALUATED_PROPOSAL');
 if(isStoredEntry(auditSnapshot,itemSnapshot))return alreadyFrozenAudit?audit:frozen(auditSnapshot);
 validateText(itemSnapshot.reason,160,'INVALID_EVALUATED_PROPOSAL');
 // agent_id, owner_id and economy_id are copies of the stored binding ids, which a binding
 // written before #1048 may hold with U+200B/U+2060/U+FEFF; proposal_id, action and both reasons stay strict.
 onlyFields(itemSnapshot.proposal,['proposal_id','agent_id','owner_id','economy_id','policy_version','action','requested_lamports','reason'],'UNKNOWN_PROPOSAL_FIELD');
 validateText(itemSnapshot.proposal.proposal_id,160,'INVALID_PROPOSAL_ID');validateText(itemSnapshot.proposal.agent_id,160,'INVALID_EVALUATED_PROPOSAL',{zeroWidth:'stored'});validateText(itemSnapshot.proposal.owner_id,160,'INVALID_EVALUATED_PROPOSAL',{zeroWidth:'stored'});validateText(itemSnapshot.proposal.economy_id,160,'INVALID_EVALUATED_PROPOSAL',{zeroWidth:'stored'});requireCondition(Number.isSafeInteger(itemSnapshot.proposal.policy_version)&&itemSnapshot.proposal.policy_version>0,'INVALID_EVALUATED_PROPOSAL');validateText(itemSnapshot.proposal.action,160,'INVALID_EVALUATED_PROPOSAL');validateText(itemSnapshot.proposal.reason,2000,'INVALID_PROPOSAL_REASON',{zeroWidth:'visible'});const requested=lamports(itemSnapshot.proposal.requested_lamports);
 if(itemSnapshot.status==='eligible_human_review'){
  requireCondition(!isBlockReason(itemSnapshot.reason),'INVALID_EVALUATED_PROPOSAL');
  requireCondition(actions.includes(itemSnapshot.proposal.action),'INVALID_EVALUATED_PROPOSAL');
  requireCondition(itemSnapshot.proposal.action!=='report'||requested===0n,'INVALID_EVALUATED_PROPOSAL');
 }
 const previous=auditSnapshot.find(entry=>entry.proposal.proposal_id===itemSnapshot.proposal.proposal_id);
 if(previous){requireCondition(canonicalJson(previous)===canonicalJson(itemSnapshot),'PROPOSAL_CONFLICT');return alreadyFrozenAudit?audit:frozen(auditSnapshot);}
 return frozen([...auditSnapshot,frozen(itemSnapshot)]);
}
