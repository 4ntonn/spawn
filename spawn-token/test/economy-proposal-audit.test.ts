import {describe,expect,it} from 'vitest';
import {createEconomyPolicy,evaluateEconomyProposal,recordEconomyProposal} from '../src/economy-policy.js';
import {LaunchError} from '../src/metadata.js';
import type {EconomyBinding,EconomyPolicy,EconomyProposal,EvaluatedEconomyProposal} from '../src/economy/types.js';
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
 allowed_actions:['propose_treasury_spend'],
 max_proposal_lamports:'10',max_reserved_lamports:'10',
});
const proposal:EconomyProposal={
 proposal_id:'p_next',agent_id:binding.agent_id,owner_id:binding.owner_id,economy_id:binding.economy_id,
 policy_version:1,action:'propose_treasury_spend',requested_lamports:'10',reason:'Consider infrastructure spending',
};
const storedAudit=(id:string):readonly EvaluatedEconomyProposal[]=>{
 const item=evaluateEconomyProposal(binding,policy,{...proposal,proposal_id:id},[]);
 return recordEconomyProposal([],item);
};

describe('evaluateEconomyProposal audit ledger shape', () => {
 it('keeps counting well-formed stored reservations and blocks beyond the reserved cap',()=>{
  const audit=storedAudit('p1');
  expect(audit).toHaveLength(1);
  expect(evaluateEconomyProposal(binding,policy,proposal,audit).reason).toBe('RESERVED_BUDGET_EXCEEDED');
 });

 it.each([
  ['null entry',[null]],
  ['number entry',[42]],
  ['string entry',['corrupted']],
  ['entry without a proposal',[{status:'eligible_human_review'}]],
  ['entry with a null proposal',[{status:'eligible_human_review',proposal:null}]],
  ['entry with a string proposal',[{status:'eligible_human_review',proposal:'corrupted'}]],
 ])('rejects a malformed audit ledger with %s as a typed error, not a raw TypeError',(_name,audit)=>{
  expect(()=>evaluateEconomyProposal(binding,policy,proposal,audit as unknown as readonly EvaluatedEconomyProposal[]))
   .toThrow(LaunchError);
  expect(()=>evaluateEconomyProposal(binding,policy,proposal,audit as unknown as readonly EvaluatedEconomyProposal[]))
   .toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('rejects forged authority flags and unknown fields on stored entries',()=>{
  const [item]=storedAudit('p1');
  expect(()=>evaluateEconomyProposal(binding,policy,proposal,[{...item,can_sign:true}] as any)).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(()=>evaluateEconomyProposal(binding,policy,proposal,[{...item,can_execute:true}] as any)).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(()=>evaluateEconomyProposal(binding,policy,proposal,[{...item,status:'approved'}] as any)).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(()=>evaluateEconomyProposal(binding,policy,proposal,[{...item,secret_key:'leak'}] as any)).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(()=>evaluateEconomyProposal(binding,policy,proposal,[{...item,proposal:null}] as any)).toThrow('INVALID_PROPOSAL_AUDIT');
 });
});
