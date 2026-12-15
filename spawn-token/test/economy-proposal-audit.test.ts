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
const evaluate=(audit:unknown)=>()=>evaluateEconomyProposal(binding,policy,proposal,audit as readonly EvaluatedEconomyProposal[]);
/** A writer before #165 stored whatever evaluateEconomyProposal returned, so a blocked entry can
 * carry fields the current writer would reject. Blocked entries never reach the reserved sum. */
const legacyBlocked=(fields:Record<string,unknown>,reason:string):EvaluatedEconomyProposal=>({
 proposal:{...proposal,...fields} as EconomyProposal,status:'blocked',reason,can_sign:false,can_execute:false,
});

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
  ['eligible entry with a null proposal',[{status:'eligible_human_review',proposal:null}]],
  ['eligible entry with a string proposal',[{status:'eligible_human_review',proposal:'corrupted'}]],
  ['blocked entry with a null proposal',[{status:'blocked',reason:'POLICY_VERSION_MISMATCH',can_sign:false,can_execute:false,proposal:null}]],
 ])('rejects a malformed audit ledger with %s as a typed error, not a raw TypeError',(_name,audit)=>{
  expect(evaluate(audit)).toThrow(LaunchError);
  expect(evaluate(audit)).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('rejects forged authority flags and unknown fields on stored entries',()=>{
  const item=storedAudit('p1')[0]!;
  expect(evaluate([{...item,can_sign:true}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,can_execute:true}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,status:'approved'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,secret_key:'leak'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,proposal:{...item.proposal,policy_version:'1'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,proposal:{...item.proposal,requested_lamports:10}}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,proposal:{...item.proposal,secret_key:'leak'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('rejects a stored eligible entry whose action the writer could never have produced',()=>{
  const item=storedAudit('p1')[0]!;
  // A forged eligible entry with an unknown action would otherwise be counted
  // toward the reserved budget and veto legitimate proposals.
  expect(evaluate([{...item,proposal:{...item.proposal,proposal_id:'p_forged',action:'bogus_action'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,proposal:{...item.proposal,proposal_id:'p_forged',action:'report',requested_lamports:'10'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('rejects a stored eligible entry with an action outside the current policy',()=>{
  const item=storedAudit('p1')[0]!;
  // A real action outside policy.allowed_actions: evaluateEconomyProposal would have
  // blocked such a proposal with ACTION_NOT_PERMITTED, so no eligible entry with
  // this action can exist under this policy — yet it would be counted toward the
  // reserved budget and veto legitimate proposals.
  expect(evaluate([{...item,proposal:{...item.proposal,proposal_id:'p_forged',action:'propose_fee_claim'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('rejects a stored eligible entry requesting more than the current policy allows',()=>{
  const item=storedAudit('p1')[0]!;
  // An amount above max_proposal_lamports: the writer would have blocked it with
  // PROPOSAL_BUDGET_EXCEEDED, so a stored eligible entry requesting more is forged.
  expect(evaluate([{...item,proposal:{...item.proposal,proposal_id:'p_forged',requested_lamports:'11'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('rejects a stored eligible entry whose agent or owner is not this binding',()=>{
  const item=storedAudit('p1')[0]!;
  // The writer blocks an identity-mismatched proposal with
  // PROPOSAL_IDENTITY_MISMATCH, so no eligible entry under this economy and
  // policy version can carry a foreign agent_id or owner_id — yet it would
  // be counted toward the reserved budget and veto legitimate proposals.
  expect(evaluate([{...item,proposal:{...item.proposal,proposal_id:'p_forged',agent_id:'someone-else'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,proposal:{...item.proposal,proposal_id:'p_forged',owner_id:'other-owner'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('rejects a stored eligible entry whose reason is a block code',()=>{
  const item=storedAudit('p1')[0]!;
  // evaluateEconomyProposal pairs every block code with status 'blocked'
  // and only marks a proposal eligible with HUMAN_REVIEW_REQUIRED, so an
  // eligible entry carrying a block code contradicts its own status — yet
  // it would be counted toward the reserved budget and veto legitimate
  // proposals. A free-text legacy reason is not a code and stays readable.
  expect(evaluate([{...item,reason:'POLICY_REVOKED'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,reason:'RESERVED_BUDGET_EXCEEDED'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  // Stored-mode text may carry invisible format characters, so a block
  // code padded with them renders as the code and must not evade the
  // exact-match check.
  expect(evaluate([{...item,reason:'POLICY_REVOKED\u200B'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,reason:'POLICY_\u200BREVOKED'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluate([{...item,reason:'POLICY_REVOKED\u2060'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(evaluateEconomyProposal(binding,policy,{...proposal,requested_lamports:'0'},[{...item,reason:'Held for review'}]).status).toBe('eligible_human_review');
 });

 it('still evaluates a stored eligible entry that satisfies the current policy',()=>{
  const small=evaluateEconomyProposal(binding,policy,{...proposal,proposal_id:'p_small',requested_lamports:'5'},[]);
  const audit=recordEconomyProposal([],small);
  expect(evaluateEconomyProposal(binding,policy,{...proposal,requested_lamports:'5'},audit)).toMatchObject({status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED'});
 });

 it('does not judge a stored eligible entry from another policy version against this policy',()=>{
  const item=storedAudit('p1')[0]!;
  // The entry belongs to policy version 2, so this policy's allowed_actions and
  // max_proposal_lamports do not apply to it; it also never reaches the reserved sum.
  const otherVersion: EvaluatedEconomyProposal={...item,proposal:{...item.proposal,proposal_id:'p_other_version',policy_version:2,action:'propose_fee_claim',requested_lamports:'999'}};
  expect(evaluateEconomyProposal(binding,policy,proposal,[otherVersion])).toMatchObject({status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED'});
 });

 it('still evaluates a ledger where a pre-#165 writer stored blocked entries with rejected fields',()=>{
  const audit=[
   legacyBlocked({proposal_id:'p_old_unapproved',policy_version:0},'OWNER_APPROVAL_REQUIRED'),
   legacyBlocked({proposal_id:'p_old_empty_agent',agent_id:''},'PROPOSAL_IDENTITY_MISMATCH'),
   legacyBlocked({proposal_id:'p_old_foreign',agent_id:'someone-else',action:'a'.repeat(500)},'PROPOSAL_IDENTITY_MISMATCH'),
  ];
  expect(evaluateEconomyProposal(binding,policy,proposal,audit)).toMatchObject({status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED'});
  expect(evaluateEconomyProposal(binding,policy,proposal,[...audit,...storedAudit('p1')]).reason).toBe('RESERVED_BUDGET_EXCEEDED');
 });
});

const record=(audit:unknown)=>()=>recordEconomyProposal(audit as readonly EvaluatedEconomyProposal[],storedAudit('p_new')[0]!);

describe('recordEconomyProposal stored audit ledger shape', () => {
 it.each([
  ['null entry',[null]],
  ['number entry',[42]],
  ['string entry',['corrupted']],
  ['entry without a proposal',[{status:'eligible_human_review'}]],
  ['blocked entry with a null proposal',[{status:'blocked',reason:'POLICY_VERSION_MISMATCH',can_sign:false,can_execute:false,proposal:null}]],
 ])('rejects a malformed stored ledger with %s as a typed error, not a raw TypeError',(_name,audit)=>{
  expect(record(audit)).toThrow(LaunchError);
  expect(record(audit)).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('does not copy a forged stored entry forward into the new ledger',()=>{
  const item=storedAudit('p1')[0]!;
  expect(record([{...item,can_sign:true}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(record([{...item,status:'approved'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(record([{...item,proposal:{...item.proposal,requested_lamports:10}}])).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('does not copy a stored eligible entry with an unproducible action forward',()=>{
  const item=storedAudit('p1')[0]!;
  expect(record([{...item,proposal:{...item.proposal,proposal_id:'p_forged',action:'bogus_action'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(record([{...item,proposal:{...item.proposal,proposal_id:'p_forged',action:'report',requested_lamports:'10'}}])).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('does not copy a stored eligible entry with a block-code reason forward, nor record one',()=>{
  const item=storedAudit('p1')[0]!;
  expect(record([{...item,reason:'POLICY_REVOKED'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(()=>recordEconomyProposal([],{...item,reason:'POLICY_REVOKED'})).toThrow('INVALID_EVALUATED_PROPOSAL');
  expect(record([{...item,reason:'POLICY_REVOKED\u200B'}])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(()=>recordEconomyProposal([],{...item,reason:'POLICY\u0600_REVOKED'})).toThrow('INVALID_EVALUATED_PROPOSAL');
 });

 it('still appends to a ledger with well-formed entries and pre-#165 blocked entries',()=>{
  const audit=[...storedAudit('p1'),legacyBlocked({proposal_id:'p_old_empty_agent',agent_id:''},'PROPOSAL_IDENTITY_MISMATCH')];
  const next=recordEconomyProposal(audit,storedAudit('p_new')[0]!);
  expect(next.map(entry=>entry.proposal.proposal_id)).toEqual(['p1','p_old_empty_agent','p_new']);
  expect(recordEconomyProposal(next,storedAudit('p_new')[0]!)).toBe(next);
 });

 it('rejects a duplicated eligible entry instead of counting its reservation twice',()=>{
  const item=storedAudit('p1')[0]!;
  expect(evaluate([item,item])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(record([item,item])).toThrow('INVALID_PROPOSAL_AUDIT');
 });
});
