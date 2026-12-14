import {describe,expect,it} from 'vitest';
import {createEconomyLedger,createEconomyPolicy,evaluateEconomyProposal,recordEconomyProposal} from '../src/economy-policy.js';
import {LaunchError} from '../src/metadata.js';
import type {EconomyBinding,EconomyPolicy,EconomyProposal} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

const binding:EconomyBinding={
 economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01',
 network:'devnet',genesis_hash:'fixture_genesis',mint_address:MINT,creator_public_key:WALLET,
 launch_signature:'fixture-launch',launch_slot:42,
};
const policy:EconomyPolicy=createEconomyPolicy({
 economy_id:binding.economy_id,owner_id:binding.owner_id,version:1,
 fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',
 platform_recipient:null,other_recipients:[],
 allowed_actions:['report','propose_treasury_spend'],
 max_proposal_lamports:'10',max_reserved_lamports:'10',
});
const proposal:EconomyProposal={
 proposal_id:'p1',agent_id:binding.agent_id,owner_id:binding.owner_id,economy_id:binding.economy_id,
 policy_version:1,action:'propose_treasury_spend',requested_lamports:'10',reason:'Consider infrastructure spending',
};
/** A stored policy is read back from the host's store, so it is untyped data here. */
const stored=(fields:Record<string,unknown>)=>({...policy,...fields}) as unknown as EconomyPolicy;
const evaluate=(storedPolicy:EconomyPolicy,item:EconomyProposal=proposal)=>()=>evaluateEconomyProposal(binding,storedPolicy,item,[]);

describe('evaluateEconomyProposal reads the stored policy like createEconomyLedger', () => {
 it('keeps evaluating a well-formed stored policy',()=>{
  expect(evaluate(policy)()).toMatchObject({status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED'});
  expect(evaluate(policy,{...proposal,requested_lamports:'11'})().reason).toBe('PROPOSAL_BUDGET_EXCEEDED');
 });

 it.each([
  ['a string basis_confirmed flag',{basis_confirmed:'false'},'INVALID_POLICY_FLAGS'],
  ['a platform share other than 2000 bps',{platform_share_bps:0},'INVALID_PLATFORM_SHARE'],
  ['an execution mode other than human review',{execution_mode:'autonomous'},'INVALID_EXECUTION_MODE'],
  ['an allowed action outside the action list',{allowed_actions:['propose_treasury_spend','sign_transaction']},'INVALID_ALLOWED_ACTIONS'],
  ['a per-proposal cap above the reserved cap',{max_proposal_lamports:'10',max_reserved_lamports:'5'},'INVALID_POLICY_BUDGET'],
 ])('rejects a stored policy with %s, as createEconomyLedger does',(_name,fields,code)=>{
  const corrupted=stored(fields);
  expect(()=>createEconomyLedger(binding,corrupted)).toThrow(code);
  expect(evaluate(corrupted)).toThrow(LaunchError);
  expect(evaluate(corrupted)).toThrow(code);
 });

 it('does not mark a proposal for an action outside the action list as eligible',()=>{
  const corrupted=stored({allowed_actions:['sign_transaction']});
  expect(evaluate(corrupted,{...proposal,action:'sign_transaction' as EconomyProposal['action'],requested_lamports:'0'})).toThrow('INVALID_ALLOWED_ACTIONS');
 });

 it('applies the documented defaults to a stored policy that omits optional fields',()=>{
  const {allowed_actions:_a,max_proposal_lamports:_p,max_reserved_lamports:_r,...legacy}=policy;
  const legacyPolicy=legacy as unknown as EconomyPolicy;
  expect(evaluate(legacyPolicy)().reason).toBe('ACTION_NOT_PERMITTED');
  expect(evaluate(legacyPolicy,{...proposal,action:'report',requested_lamports:'0'})()).toMatchObject({status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED'});
 });
});

describe('evaluateEconomyProposal proposal_id conflict', () => {
 it('blocks a changed proposal reusing a recorded proposal_id, while an identical re-evaluation stays eligible',()=>{
  const original:EconomyProposal={...proposal,requested_lamports:'9'};
  const recorded=recordEconomyProposal([],evaluateEconomyProposal(binding,policy,original,[]));
  expect(evaluateEconomyProposal(binding,policy,original,recorded)).toMatchObject({status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED',can_sign:false,can_execute:false});
  const control:EconomyProposal={...proposal,proposal_id:'p2',requested_lamports:'2'};
  expect(evaluateEconomyProposal(binding,policy,control,recorded)).toMatchObject({status:'blocked',reason:'RESERVED_BUDGET_EXCEEDED'});
  const changed:EconomyProposal={...original,requested_lamports:'10'};
  expect(evaluateEconomyProposal(binding,policy,changed,recorded)).toMatchObject({status:'blocked',reason:'PROPOSAL_CONFLICT',can_sign:false,can_execute:false});
 });
});
