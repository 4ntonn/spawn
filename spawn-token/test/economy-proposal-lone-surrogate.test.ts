import {describe,expect,it} from 'vitest';
import {createEconomyPolicy,evaluateEconomyProposal,recordEconomyProposal} from '../src/economy-policy.js';
import type {EconomyBinding,EconomyPolicy,EconomyProposal,EvaluatedEconomyProposal} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

// Before #614 (8fbbbd7) validateText allowed a lone UTF-16 surrogate, so
// recordEconomyProposal stored reasons and ids that hold one (for example a
// reason cut in the middle of an emoji). #614 added the rule for on-chain
// launch text, but the stored-audit reader re-applies it, so one such entry
// made every later evaluate/record on that ledger throw INVALID_PROPOSAL_AUDIT.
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
// Written by recordEconomyProposal at 8fbbbd7^ (before #614), byte for byte.
const legacyEntry=(fields:Partial<EconomyProposal>):EvaluatedEconomyProposal=>({
 proposal:{...proposal('p_legacy','Renew hosting'),...fields},status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED',can_sign:false,can_execute:false,
});
const sameEconomy:[string,Partial<EconomyProposal>][]=[
 ['a reason cut inside an emoji (lone high surrogate at the end)',{proposal_id:'p_high_end',reason:'Renew hosting \ud83d'}],
 ['a reason that starts with a lone low surrogate',{proposal_id:'p_low_start',reason:'\ude80 launch party'}],
 ['a reason with a lone high surrogate inside',{proposal_id:'p_high_mid',reason:'Pay \ud83d hosting'}],
 ['a proposal_id of only a lone surrogate',{proposal_id:'\ud83d'}],
 ['a proposal_id with a lone surrogate inside',{proposal_id:'p\udc00old'}],
];

describe('stored economy audit entries with a lone surrogate', () => {
 it.each(sameEconomy)('an entry with %s still loads and still reserves budget',(_label,fields)=>{
  const audit=JSON.parse(JSON.stringify([legacyEntry(fields)])) as EvaluatedEconomyProposal[];
  const next=evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),audit);
  expect(next.status).toBe('eligible_human_review');
  const after=recordEconomyProposal(audit,next);
  expect(after).toHaveLength(2);
  // 4 + 4 reserved; a third 4-lamport request exceeds the 10-lamport cap.
  expect(evaluateEconomyProposal(binding,policy,proposal('p_third','More hosting'),after).reason).toBe('RESERVED_BUDGET_EXCEEDED');
  // Saving the stored entry back is an idempotent replay.
  expect(recordEconomyProposal(after,after[0]!)).toBe(after);
 });

 it('an entry of another economy whose ids hold a lone surrogate still loads and is not counted here',()=>{
  const audit=[legacyEntry({economy_id:'economy\ud83d02',agent_id:'agent\udc0002',owner_id:'owner\ud83d02',proposal_id:'p_other',reason:'Other economy'})];
  const next=evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),audit);
  expect(next.status).toBe('eligible_human_review');
  const after=recordEconomyProposal(audit,next);
  expect(after).toHaveLength(2);
  expect(evaluateEconomyProposal(binding,policy,proposal('p_third','More hosting'),after).status).toBe('eligible_human_review');
  expect(recordEconomyProposal(after,after[0]!)).toBe(after);
 });

 it('an entry whose own reason holds a lone surrogate still loads and saves back as a replay',()=>{
  const audit=[{...legacyEntry({proposal_id:'p_top'}),reason:'Held \ud83d'}];
  const next=evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),audit);
  expect(next.status).toBe('eligible_human_review');
  const replayed=recordEconomyProposal(audit,audit[0]!);
  expect(replayed).toStrictEqual(audit);
  expect(Object.isFrozen(replayed)).toBe(true);
  expect(Object.isFrozen(audit)).toBe(false);
 });

 it('a blocked entry with a lone surrogate in its proposal reason saves back as a replay',()=>{
  const audit=[{...legacyEntry({agent_id:'agent_02',proposal_id:'p_blocked',reason:'Wrong agent \ud83d'}),status:'blocked' as const,reason:'PROPOSAL_IDENTITY_MISMATCH'}];
  expect(evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),audit).status).toBe('eligible_human_review');
  const replayed=recordEconomyProposal(audit,audit[0]!);
  expect(replayed).toStrictEqual(audit);
  expect(Object.isFrozen(replayed)).toBe(true);
  expect(Object.isFrozen(audit)).toBe(false);
 });

 it('saving back a stored entry with a zero-width-only reason (written before #1048) is a replay',()=>{
  const audit=[legacyEntry({proposal_id:'p_zw',reason:'\u200b'})];
  const replayed=recordEconomyProposal(audit,audit[0]!);
  expect(replayed).toStrictEqual(audit);
  expect(Object.isFrozen(replayed)).toBe(true);
  expect(Object.isFrozen(audit)).toBe(false);
 });

 it('keeps typed refusals when a stored blocked entry cannot be snapshotted or its candidate is invalid',()=>{
  const item=evaluateEconomyProposal(binding,policy,proposal('p_old','Renew hosting'),[]);
  const bad={...item,proposal:{...item.proposal,agent_id:'agent\udc0001'}};
  let reads=0;
  const getters:[string,PropertyDescriptor][]=[
   ['INVALID_PROPOSAL_AUDIT',{get(){throw new Error('getter');},enumerable:true}],
   ['INVALID_EVALUATED_PROPOSAL',{get(){return reads++%2?'p_old':'p_other';},enumerable:true}],
  ];
  for(const [code,getter] of getters){
   const stored={...legacyEntry({}),status:'blocked' as const,reason:'POLICY_VERSION_MISMATCH'};
   Object.defineProperty(stored.proposal,'proposal_id',getter);
   expect(()=>recordEconomyProposal([stored],bad)).toThrow(
    expect.objectContaining({name:'LaunchError',code}),
   );
  }
  expect(reads).toBe(1);
 });

 it('keeps the error code of a new item when a stored entry cannot be compared',()=>{
  // A writer before #165 stored blocked entries without validation (see economy-proposal-audit.test.ts).
  const audit=[{...legacyEntry({proposal_id:'p_old',policy_version:1.5}),status:'blocked' as const,reason:'POLICY_VERSION_MISMATCH'}];
  const item=evaluateEconomyProposal(binding,policy,proposal('p_old','Renew hosting'),[]);
  expect(()=>recordEconomyProposal(audit,{...item,proposal:{...item.proposal,agent_id:'agent\udc0001'}})).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_EVALUATED_PROPOSAL'}),
  );
 });

 it('still refuses a lone surrogate in a new proposal or a new item',()=>{
  expect(()=>evaluateEconomyProposal(binding,policy,proposal('p_new','Renew hosting \ud83d'),[])).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_REASON'}),
  );
  expect(()=>evaluateEconomyProposal(binding,policy,proposal('p\ud83dnew','Renew hosting'),[])).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_ID'}),
  );
  const item=evaluateEconomyProposal(binding,policy,proposal('p_new','Renew hosting'),[]);
  expect(()=>recordEconomyProposal([],{...item,proposal:{...item.proposal,reason:'Renew hosting \ud83d'}})).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_REASON'}),
  );
  expect(()=>recordEconomyProposal([],{...item,proposal:{...item.proposal,agent_id:'agent\udc0001'}})).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_EVALUATED_PROPOSAL'}),
  );
  // A changed item under a stored proposal_id is still a conflict, not a replay.
  const audit=[legacyEntry({proposal_id:'p_high_end',reason:'Renew hosting \ud83d'})];
  expect(()=>recordEconomyProposal(audit,{...item,proposal:{...item.proposal,proposal_id:'p_high_end'}})).toThrow(
   expect.objectContaining({name:'LaunchError',code:'PROPOSAL_CONFLICT'}),
  );
 });

 it('keeps the other stored text rules',()=>{
  for(const reason of ['Renew‮hosting','Renew\u0085hosting',' Renew hosting'])
   expect(()=>evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),[legacyEntry({reason})])).toThrow(
    expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_AUDIT'}),
   );
 });
});
