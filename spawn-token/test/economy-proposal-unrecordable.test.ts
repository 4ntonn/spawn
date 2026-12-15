import {describe,expect,it} from 'vitest';
import {createEconomyPolicy,evaluateEconomyProposal,recordEconomyProposal} from '../src/economy-policy.js';
import type {EconomyBinding,EconomyPolicy,EconomyProposal} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

// evaluateEconomyProposal validated only proposal_id, reason and
// requested_lamports. A proposal whose agent_id (copied from a binding that
// was never validated here) held a control character, a lone surrogate, or
// more than 160 bytes evaluated as eligible_human_review, and
// recordEconomyProposal then refused that very verdict with
// INVALID_EVALUATED_PROPOSAL. Evaluating must fail closed with the same
// typed error recording would raise instead of returning that eligible
// verdict, while
// ids stored before #1048 (zero-width characters) keep evaluating and
// recording, as economy-proposal-stored-zero-width-ids.test.ts pins.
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
const proposal=(fields:Partial<EconomyProposal>={}):EconomyProposal=>({
 proposal_id:'p1',agent_id:binding.agent_id,owner_id:binding.owner_id,economy_id:binding.economy_id,
 policy_version:1,action:'propose_treasury_spend',requested_lamports:'4',reason:'Renew hosting',...fields,
});

describe('evaluateEconomyProposal never returns an eligible verdict recordEconomyProposal refuses',()=>{
 it.each([
  ['a control character','agent\u0001_01'],
  ['a lone surrogate','agent\ud83d_01'],
  ['more than 160 bytes','a'.repeat(161)],
  ['surrounding whitespace',' agent_01'],
  ['an empty string',''],
 ])('refuses an agent_id with %s instead of marking it eligible',(_label,agent_id)=>{
  const forgedBinding={...binding,agent_id};
  expect(()=>evaluateEconomyProposal(forgedBinding,policy,proposal({agent_id}),[]))
   .toThrow('INVALID_EVALUATED_PROPOSAL');
 });


 it('still returns a blocked verdict for a mismatched unrecordable agent_id',()=>{
  const verdict=evaluateEconomyProposal(binding,policy,proposal({agent_id:'agent\u0001_02'}),[]);
  expect([verdict.status,verdict.reason]).toEqual(['blocked','PROPOSAL_IDENTITY_MISMATCH']);
 });

 it('still evaluates and records a proposal whose ids hold stored zero-width characters',()=>{
  const ids={economy_id:'economy\u200b01',agent_id:'agent\u206001',owner_id:'owner\ufeff01'};
  const storedBinding={...binding,...ids};
  const storedPolicy={...policy,economy_id:ids.economy_id,owner_id:ids.owner_id};
  const verdict=evaluateEconomyProposal(storedBinding,storedPolicy,proposal(ids),[]);
  expect([verdict.status,verdict.reason]).toEqual(['eligible_human_review','HUMAN_REVIEW_REQUIRED']);
  expect(recordEconomyProposal([],verdict)).toHaveLength(1);
 });

 it('still evaluates and records an ordinary proposal',()=>{
  const verdict=evaluateEconomyProposal(binding,policy,proposal(),[]);
  expect(verdict.status).toBe('eligible_human_review');
  expect(recordEconomyProposal([],verdict)).toHaveLength(1);
 });
});
