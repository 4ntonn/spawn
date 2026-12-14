import {describe,expect,it} from 'vitest';
import {createEconomyPolicy,evaluateEconomyProposal,recordEconomyProposal} from '../src/economy-policy.js';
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
 allowed_actions:['propose_treasury_spend'],
 max_proposal_lamports:'10',max_reserved_lamports:'10',
});
const proposal=(proposal_id:string,reason:string):EconomyProposal=>({
 proposal_id,agent_id:binding.agent_id,owner_id:binding.owner_id,economy_id:binding.economy_id,
 policy_version:1,action:'propose_treasury_spend',requested_lamports:'4',reason,
});

describe('economy proposal reason of only lone combining marks',()=>{
 it('refuses a new reason with no base character to render on',()=>{
  for(const reason of ['\u0301','\u20d0','\u0301\u20d0','\u200b\u0301'])
   expect(()=>evaluateEconomyProposal(binding,policy,proposal('p_blank',reason),[])).toThrow(
    expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_REASON'}),
   );
 });

 it('refuses recording such a reason directly',()=>{
  const item=evaluateEconomyProposal(binding,policy,proposal('p_new','Renew hosting'),[]);
  expect(()=>recordEconomyProposal([],{...item,proposal:{...item.proposal,reason:'\u0301'}})).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_REASON'}),
  );
 });

 it('still accepts marks on a visible base, including Thai prose',()=>{
  for(const reason of ['Pay \u0301hosting','\u0e0b\u0e37\u0e49\u200b\u0e40\u0e0b\u0e34\u0e23\u0e4c\u0e1f\u0e40\u0e27\u0e2d\u0e23\u0e4c'])
   expect(evaluateEconomyProposal(binding,policy,proposal('p_visible',reason),[]).status).toBe('eligible_human_review');
 });
});
