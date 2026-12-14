import {describe,expect,it} from 'vitest';
import {createEconomyPolicy,evaluateEconomyProposal,recordEconomyProposal} from '../src/economy-policy.js';
import type {EconomyBinding,EconomyPolicy,EconomyProposal,EvaluatedEconomyProposal} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

// A proposal reason is free text, not a name. #1048 made validateText refuse
// U+200B/U+2060/U+FEFF everywhere, so a Thai reason with U+200B word breaks
// was refused, and an audit entry stored before #1048 with such a reason made
// every later evaluate/record on that ledger throw INVALID_PROPOSAL_AUDIT.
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
// Written by recordEconomyProposal at fb13626^ (ace7dfb, before #1048), byte for byte.
const legacyEntry=(proposal_id:string,reason:string):EvaluatedEconomyProposal=>({
 proposal:proposal(proposal_id,reason),status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED',can_sign:false,can_execute:false,
});
const thai='\u0e0b\u0e37\u0e49\u0e2d\u200b\u0e40\u0e0b\u0e34\u0e23\u0e4c\u0e1f\u0e40\u0e27\u0e2d\u0e23\u0e4c\u200b\u0e40\u0e1e\u0e34\u0e48\u0e21';
const legacy:[string,string][]=[
 ['U+200B word breaks (Thai)',thai],
 ['U+FEFF inside pasted text','Pay hosting\ufeff invoice'],
 ['U+2060 word joiner','Pay\u2060hosting'],
 // The old writer also stored reasons with no visible text at all.
 ['only U+200B','\u200b'],
 ['only zero-width characters','\u200b\u2060\u200b'],
];

describe('economy proposal reason with zero-width characters', () => {
 it.each(legacy)('a stored audit entry with %s still loads and still reserves budget',(_label,reason)=>{
  const audit=[legacyEntry('p_legacy',reason)];
  const next=evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),audit);
  expect(next.status).toBe('eligible_human_review');
  const after=recordEconomyProposal(audit,next);
  expect(after).toHaveLength(2);
  // 4 + 4 reserved; a third 4-lamport request exceeds the 10-lamport cap.
  expect(evaluateEconomyProposal(binding,policy,proposal('p_third','More hosting'),after).reason).toBe('RESERVED_BUDGET_EXCEEDED');
 });

 // Ids the writer at ace7dfb stored (legacy-audit-ids.json), byte for byte.
 const legacyIdEntry=(fields:Partial<EconomyProposal>):EvaluatedEconomyProposal=>({
  proposal:{...proposal('p_legacy','Renew hosting'),...fields},status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED',can_sign:false,can_execute:false,
 });
 it.each([
  ['only U+200B','\u200b'],
  ['U+200B inside','p\u200bold'],
  ['U+2060 and U+FEFF inside','p\u2060old\ufeff1'],
 ])('a stored audit entry with a proposal_id of %s still loads and still reserves budget',(_label,proposal_id)=>{
  const audit=[legacyIdEntry({proposal_id})];
  const next=evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),audit);
  expect(next.status).toBe('eligible_human_review');
  const after=recordEconomyProposal(audit,next);
  expect(after).toHaveLength(2);
  expect(evaluateEconomyProposal(binding,policy,proposal('p_third','More hosting'),after).reason).toBe('RESERVED_BUDGET_EXCEEDED');
 });

 it.each([
  ['zero-width characters inside',{economy_id:'economy\u200b02',agent_id:'agent\u206002',owner_id:'owner\ufeff02',proposal_id:'p_other'}],
  ['only zero-width characters',{economy_id:'\u200b',agent_id:'\u2060',owner_id:'\u200b\u200b',proposal_id:'p_other2'}],
 ])('a stored entry of another economy with ids of %s still loads and is not counted here',(_label,fields)=>{
  const audit=[legacyIdEntry(fields)];
  const next=evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),audit);
  expect(next.status).toBe('eligible_human_review');
  const after=recordEconomyProposal(audit,next);
  expect(after).toHaveLength(2);
  // Only this economy's 4 lamports are reserved: a 4-lamport request still fits.
  expect(evaluateEconomyProposal(binding,policy,proposal('p_third','More hosting'),after).status).toBe('eligible_human_review');
 });

 it('still refuses zero-width characters in the proposal id and action of a new item',()=>{
  const item=evaluateEconomyProposal(binding,policy,proposal('p_new','Renew hosting'),[]);
  expect(()=>recordEconomyProposal([],{...item,proposal:{...item.proposal,proposal_id:'p\u200bnew'}})).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_ID'}),
  );
  // agent_id/owner_id/economy_id copy the stored binding ids, which may hold
  // zero-width from a writer before #1048 (economy-proposal-stored-zero-width-ids.test.ts).
  expect(()=>recordEconomyProposal([],{...item,proposal:{...item.proposal,action:'report\u200b' as never}})).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_EVALUATED_PROPOSAL'}),
  );
 });

 it('accepts a new Thai reason with U+200B and reads it back from the stored audit',()=>{
  const item=evaluateEconomyProposal(binding,policy,proposal('p_thai',thai),[]);
  expect(item.status).toBe('eligible_human_review');
  const audit=recordEconomyProposal([],item);
  expect(evaluateEconomyProposal(binding,policy,proposal('p_next','Renew hosting'),audit).status).toBe('eligible_human_review');
 });

 it('still refuses a new reason with no visible text',()=>{
  for(const reason of ['\u200b','\u200b\u2060\u200b','\ufeff\u2060',
   // Interlinear annotation anchors and Egyptian hieroglyph format
   // controls render as nothing, as do the blank fillers and the other
   // default-ignorable format characters — none of them is visible text.
   '\ufff9','\ufffa','\ufffb','\u{13430}','\u{13435}','\u{1343f}',
   '\ufff9\ufffb','\u{13430}\u{1343f}','\u2800','\u115f','\u3164','\uffa0',
   '\u00ad','\u034f','\u061c'])
   expect(()=>evaluateEconomyProposal(binding,policy,proposal('p_blank',reason),[])).toThrow(
    expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_REASON'}),
   );
 });

 it('still accepts a new reason with format controls embedded in visible prose',()=>{
  for(const reason of ['Pay hosting\u{13430} invoice','Pay\ufff9 hosting','Pay\u2800hosting','Pay\u061chosting'])
   expect(evaluateEconomyProposal(binding,policy,proposal('p_embedded',reason),[]).status).toBe('eligible_human_review');
 });

 it('keeps the zero-width rule on ids',()=>{
  expect(()=>evaluateEconomyProposal(binding,policy,proposal('p\u200bnext','Renew hosting'),[])).toThrow(
   expect.objectContaining({name:'LaunchError',code:'INVALID_PROPOSAL_ID'}),
  );
 });
});
