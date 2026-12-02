import {describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {createEconomyLedger,createEconomyPolicy,economyTreasuryReport,reconcileEconomyFee} from '../src/economy-policy.js';
import type {EconomyBinding,EconomyLedger,FinalizedFeeReceipt} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const binding:EconomyBinding={
 economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01',
 network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',mint_address:MINT,creator_public_key:WALLET,
 launch_signature:'launch-sig',launch_slot:42,
};
const policy=createEconomyPolicy({
 economy_id:binding.economy_id,owner_id:binding.owner_id,version:1,
 fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',
 platform_recipient:PLATFORM,other_recipients:[{address:WALLET,share_bps:8000}],
 allowed_actions:['report','propose_fee_claim'],max_proposal_lamports:'100',max_reserved_lamports:'200',
});
function fee(overrides:Partial<FinalizedFeeReceipt>={}):FinalizedFeeReceipt{
 return {
  receipt_id:'r1',economy_id:binding.economy_id,network:binding.network,genesis_hash:binding.genesis_hash,
  mint_address:binding.mint_address,transaction_signature:'sig-r1',slot:50,event_index:0,status:'finalized',
  source:'pump_shared_creator_distribution',fee_basis:'creator_fees_received',
  eligible_received_lamports:'100',platform_received_lamports:'20',source_distributed_lamports:'100',
  source_dust_lamports:'0',policy_version:1,...overrides,
 };
}
const stored=(storedPolicy:unknown):EconomyLedger=>({...JSON.parse(JSON.stringify(reconcileEconomyFee(createEconomyLedger(binding,policy),fee()))),policy:storedPolicy});
const next=fee({receipt_id:'r2',transaction_signature:'sig-r2',event_index:1});

describe('a reloaded ledger reads its stored policy the way createEconomyLedger read it',()=>{
 it.each([
  ['a string basis_confirmed flag',{...policy,basis_confirmed:'false'},'INVALID_POLICY_FLAGS'],
  ['an execution mode other than human review',{...policy,execution_mode:'autonomous'},'INVALID_EXECUTION_MODE'],
  ['an action outside the action list',{...policy,allowed_actions:['sign_transaction']},'INVALID_ALLOWED_ACTIONS'],
  ['a duplicated platform recipient',{...policy,other_recipients:[{address:PLATFORM,share_bps:8000}]},'DUPLICATE_RECIPIENT'],
  ['an unknown field',{...policy,signer_secret:'never-store'},'UNKNOWN_POLICY_FIELD'],
 ])('refuses %s with the code createEconomyLedger uses',(_name,storedPolicy,code)=>{
  expect(()=>createEconomyLedger(binding,storedPolicy as never)).toThrow(code);
  const ledger=stored(storedPolicy);
  expect(()=>economyTreasuryReport(ledger,[])).toThrow(code);
  expect(()=>reconcileEconomyFee(ledger,next)).toThrow(code);
 });

 it.each([
  ['another economy',{...policy,economy_id:'economy_02'}],
  ['another owner',{...policy,owner_id:'owner_02'}],
 ])('refuses a policy of %s, which createEconomyLedger never stores',(_name,storedPolicy)=>{
  expect(()=>createEconomyLedger(binding,storedPolicy)).toThrow('INACTIVE_ECONOMY_POLICY');
  const ledger=stored(storedPolicy);
  expect(()=>economyTreasuryReport(ledger,[])).toThrow('POLICY_IDENTITY_MISMATCH');
  expect(()=>reconcileEconomyFee(ledger,{...next,policy_version:storedPolicy.version})).toThrow('POLICY_IDENTITY_MISMATCH');
 });

 it('does not append a receipt to a ledger whose policy has no version, which would leave a ledger it cannot reload',()=>{
  const {version:_version,...withoutVersion}=policy;
  const {policy_version:_receiptVersion,...unversioned}=next;
  const ledger=stored(withoutVersion);
  expect(()=>reconcileEconomyFee(ledger,unversioned as FinalizedFeeReceipt)).toThrow('INVALID_POLICY_VERSION');
  expect(()=>economyTreasuryReport(ledger,[])).toThrow('INVALID_POLICY_VERSION');
 });

 it('still reloads, reports and extends a ledger whose policy was rotated, revoked or stored without optional fields',()=>{
  const {allowed_actions:_a,max_proposal_lamports:_p,max_reserved_lamports:_r,...minimal}=policy;
  for(const storedPolicy of [policy,{...policy,version:2},{...policy,revoked:true},{...policy,approval_status:'proposed'},minimal]){
   const ledger=stored(storedPolicy);
   expect(economyTreasuryReport(ledger,[])).toMatchObject({receipt_count:1,eligible_received_lamports:'100',platform_entitlement_lamports:'20'});
   expect(reconcileEconomyFee(ledger,{...next,policy_version:storedPolicy.version}).receipts).toHaveLength(2);
  }
 });

 // Ledgers written by released writers before #101, which checked platform_recipient only when truthy.
 // Each is the JSON output of createEconomyLedger + reconcileEconomyFee(r1) run on that commit's own source.
 const legacyReceipt={...fee(),platform_received_lamports:'0'};
 const legacy:readonly [string,EconomyLedger][]=[
  ['8343829, report-only policy with platform_recipient ""',{binding,receipts:[legacyReceipt],policy:{
   economy_id:'economy_01',owner_id:'owner_01',version:1,fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',
   platform_recipient:'',allowed_actions:['report'],other_recipients:[],max_proposal_lamports:'0',max_reserved_lamports:'0',revoked:false,
   platform_share_bps:2000,execution_mode:'human_review_only'}} as unknown as EconomyLedger],
  ['aa1c6cb, fee-claim policy with platform_recipient ""',{binding,receipts:[legacyReceipt],policy:{
   economy_id:'economy_01',owner_id:'owner_01',version:1,fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',
   platform_recipient:'',other_recipients:[{address:WALLET,share_bps:8000}],allowed_actions:['report','propose_fee_claim'],
   max_proposal_lamports:'100',max_reserved_lamports:'200',revoked:false,platform_share_bps:2000,execution_mode:'human_review_only'}} as unknown as EconomyLedger],
 ];

 it.each(legacy)('still reports and extends the ledger written by %s',(_name,ledger)=>{
  const reloaded=JSON.parse(JSON.stringify(ledger)) as EconomyLedger;
  expect(economyTreasuryReport(reloaded,[])).toMatchObject({receipt_count:1,eligible_received_lamports:'100',platform_entitlement_lamports:'20',platform_outstanding_lamports:'20'});
  const extended=reconcileEconomyFee(reloaded,{...next,platform_received_lamports:'0'});
  expect(extended.receipts).toHaveLength(2);
  expect(extended.policy.platform_recipient).toBe('');
  expect(economyTreasuryReport(extended,[]).receipt_count).toBe(2);
 });

 it.each([false,0])('also reads a pre-#101 falsy platform_recipient %j as no recipient',(value)=>{
  const ledger=stored({...policy,platform_recipient:value,other_recipients:[]});
  expect(economyTreasuryReport(ledger,[]).receipt_count).toBe(1);
 });

 it('keeps refusing what the current writer refuses and what the legacy reading does not cover',()=>{
  expect(()=>createEconomyPolicy({economy_id:'economy_01',owner_id:'owner_01',version:1,platform_recipient:''})).toThrow('INVALID_PUBLIC_KEY');
  const [,legacyLedger]=legacy[0]!;
  for(const [storedPolicy,code] of [
   [{...legacyLedger.policy,economy_id:'economy_02'},'POLICY_IDENTITY_MISMATCH'],
   [{...legacyLedger.policy,execution_mode:'autonomous'},'INVALID_EXECUTION_MODE'],
   [{...policy,platform_recipient:'not-a-public-key'},'INVALID_PUBLIC_KEY'],
  ] as const){
   const ledger={...legacyLedger,policy:storedPolicy} as unknown as EconomyLedger;
   expect(()=>economyTreasuryReport(ledger,[])).toThrow(code);
   expect(()=>reconcileEconomyFee(ledger,next)).toThrow(code);
  }
 });
});
