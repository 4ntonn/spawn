import {describe,expect,it} from 'vitest';
import {createEconomyLedger,createEconomyPolicy,economyTreasuryReport,evaluateEconomyProposal,recordEconomyProposal} from '../src/economy-policy.js';
import {LaunchError} from '../src/metadata.js';
import type {EconomyBinding,EconomyPolicy,EconomyProposal,EvaluatedEconomyProposal} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

// economyTreasuryReport counted audit entries by filtering on economy_id
// alone, without the stored-entry validation evaluateEconomyProposal and
// recordEconomyProposal run on the same list. A duplicated eligible
// proposal_id was counted twice, and a malformed blocked row (for example
// one claiming can_sign) was counted as a real blocked proposal. The report
// now runs requireStoredAuditEntry + requireUniqueProposalIds
// before counting, with the same legacy-blocked readability as evaluate.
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
 max_proposal_lamports:'10',max_reserved_lamports:'100',
});
const ledger=createEconomyLedger(binding,policy);
const proposal=(proposal_id:string,overrides:Partial<EconomyProposal>={}):EconomyProposal=>({
 proposal_id,agent_id:binding.agent_id,owner_id:binding.owner_id,economy_id:binding.economy_id,
 policy_version:1,action:'propose_treasury_spend',requested_lamports:'10',
 reason:'Consider infrastructure spending',...overrides,
});
const eligible=(id:string):EvaluatedEconomyProposal=>evaluateEconomyProposal(binding,policy,proposal(id),[]);
const blocked=(id:string):EvaluatedEconomyProposal=>evaluateEconomyProposal(
 binding,policy,proposal(id,{action:'propose_fee_claim'}),[],
);
const report=(audit:unknown)=>()=>economyTreasuryReport(ledger,audit as readonly EvaluatedEconomyProposal[]);

describe('economyTreasuryReport stored audit validation',()=>{
 it('counts a well-formed audit exactly as before',()=>{
  let audit=recordEconomyProposal([],eligible('p1'));
  audit=recordEconomyProposal(audit,blocked('p2'));
  audit=recordEconomyProposal(audit,eligible('p3'));
  expect(economyTreasuryReport(ledger,audit)).toMatchObject({
   proposal_count:3,blocked_proposal_count:1,receipt_count:0,
  });
  expect(economyTreasuryReport(ledger,[])).toMatchObject({
   proposal_count:0,blocked_proposal_count:0,
  });
 });

 it('rejects a duplicated eligible proposal_id instead of counting it twice',()=>{
  const item=eligible('p1');
  expect(report([item,item])).toThrow(LaunchError);
  expect(report([item,item])).toThrow('INVALID_PROPOSAL_AUDIT');
  // The same proposal recorded once still counts once.
  expect(economyTreasuryReport(ledger,[item]).proposal_count).toBe(1);
 });

 it('rejects a duplicated blocked proposal_id instead of counting it twice',()=>{
  const item=blocked('p1');
  expect(report([item,item])).toThrow('INVALID_PROPOSAL_AUDIT');
  // One id cannot be both blocked and eligible either: recordEconomyProposal
  // is idempotent by proposal_id whatever the status.
  expect(report([item,eligible('p1')])).toThrow('INVALID_PROPOSAL_AUDIT');
  expect(economyTreasuryReport(ledger,[item])).toMatchObject({
   proposal_count:1,blocked_proposal_count:1,
  });
 });

 it('rejects a malformed blocked entry instead of counting it as blocked',()=>{
  const item=blocked('p1');
  expect(item.status).toBe('blocked');
  for(const forged of [
   {...item,can_sign:true},
   {...item,can_execute:true},
   {...item,status:'approved'},
   {...item,proposal:null},
   {...item,secret_key:'leak'},
  ]){
   expect(report([forged])).toThrow('INVALID_PROPOSAL_AUDIT');
  }
  expect(economyTreasuryReport(ledger,[item])).toMatchObject({
   proposal_count:1,blocked_proposal_count:1,
  });
 });

 it('rejects malformed and sparse audit entries with a typed error',()=>{
  for(const audit of [[null],[42],['corrupted'],[{status:'eligible_human_review'}]]){
   expect(report(audit)).toThrow(LaunchError);
   expect(report(audit)).toThrow('INVALID_PROPOSAL_AUDIT');
  }
  const sparse=new Array(2) as EvaluatedEconomyProposal[];
  sparse[1]=eligible('p1');
  expect(report(sparse)).toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('rejects a forged eligible entry this policy could never have produced',()=>{
  const item=eligible('p1');
  expect(report([{...item,proposal:{...item.proposal,action:'propose_fee_claim'}}]))
   .toThrow('INVALID_PROPOSAL_AUDIT');
  expect(report([{...item,proposal:{...item.proposal,requested_lamports:'11'}}]))
   .toThrow('INVALID_PROPOSAL_AUDIT');
 });

 it('still counts a legacy blocked entry stored without proposal validation',()=>{
  // A writer before #165 stored blocked entries evaluateEconomyProposal
  // returned, including fields the current writer rejects; those rows stay
  // readable in evaluate/record, so they stay countable here.
  const legacy:EvaluatedEconomyProposal={
   proposal:{...proposal('p_old'),policy_version:0,agent_id:''},
   status:'blocked',reason:'OWNER_APPROVAL_REQUIRED',can_sign:false,can_execute:false,
  };
  expect(economyTreasuryReport(ledger,[legacy])).toMatchObject({
   proposal_count:1,blocked_proposal_count:1,
  });
 });

 it('does not count entries from another economy, but still validates them',()=>{
  const foreign=eligible('p_foreign');
  const other:EvaluatedEconomyProposal={
   ...foreign,proposal:{...foreign.proposal,economy_id:'economy_02'},
  };
  expect(economyTreasuryReport(ledger,[other,eligible('p1')]).proposal_count).toBe(1);
  expect(report([{...other,can_sign:true}])).toThrow('INVALID_PROPOSAL_AUDIT');
 });
});
