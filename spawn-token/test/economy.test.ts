import {describe,it,expect,beforeEach} from 'vitest';
import * as token from '../src/index.js';
import {PublicKey} from '@solana/web3.js';
import {WALLET,MINT} from './fixtures.js';
const api=token as unknown as Record<string,(...args:any[])=>any>;
beforeEach(()=>{for(const name of ['registerEconomy','createEconomyPolicy','evaluateEconomyProposal','recordEconomyProposal','createEconomyLedger','reconcileEconomyFee','economyTreasuryReport'])expect(api[name],name).toBeTypeOf('function');});
const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const receipt={intent_id:'launch_01',transaction_signature:'public-fixture-signature',network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',slot:42,status:'finalized',mint_address:MINT,creator_public_key:WALLET};
const association={economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01'};
function binding(){expect(api.registerEconomy).toBeTypeOf('function');return api.registerEconomy!([],association,receipt);}
function policy(overrides:Record<string,unknown>={}){expect(api.createEconomyPolicy).toBeTypeOf('function');return api.createEconomyPolicy!({economy_id:'economy_01',owner_id:'owner_01',version:1,fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',platform_recipient:PLATFORM,other_recipients:[{address:WALLET,share_bps:8000}],allowed_actions:['report','propose_fee_claim','propose_fee_setup','propose_treasury_spend'],max_proposal_lamports:'10',max_reserved_lamports:'20',revoked:false,...overrides});}
function fee(id='event_01',amount='7',platform='1'){return {receipt_id:id,economy_id:'economy_01',network:'devnet',genesis_hash:receipt.genesis_hash,mint_address:MINT,transaction_signature:`sig-${id}`,slot:50,event_index:0,status:'finalized',source:'pump_shared_creator_distribution',fee_basis:'creator_fees_received',eligible_received_lamports:amount,platform_received_lamports:platform,source_distributed_lamports:amount,source_dust_lamports:'0',policy_version:1};}
describe('immutable per-agent economy association',()=>{
 it('binds only a finalized matching launch intent',()=>{const b=binding();expect(b.agent_id).toBe('agent_01');expect(Object.isFrozen(b)).toBe(true);expect(()=>api.registerEconomy!([],{...association,launch_intent_id:'other'},receipt)).toThrow('LAUNCH_INTENT_MISMATCH');expect(()=>api.registerEconomy!([],association,{...receipt,status:'confirmed'})).toThrow('UNFINALIZED_LAUNCH');});
 it('is idempotent and prevents a token or agent being rebound',()=>{const b=binding();expect(api.registerEconomy!([b],association,receipt)).toBe(b);expect(()=>api.registerEconomy!([b],{...association,agent_id:'other'},receipt)).toThrow('ECONOMY_ASSOCIATION_CONFLICT');expect(()=>api.registerEconomy!([b],association,{...receipt,mint_address:PLATFORM})).toThrow('ECONOMY_ASSOCIATION_CONFLICT');});
});
describe('explicit owner policy and proposal authority',()=>{
 it('keeps the 20% share proposed and unresolved until owner decisions exist',()=>{const p=api.createEconomyPolicy!({economy_id:'e',owner_id:'o',version:1});expect(p.platform_share_bps).toBe(2000);expect(p.platform_recipient).toBeNull();expect(p.other_recipients).toEqual([]);expect(p.basis_confirmed).toBe(false);expect(p.approval_status).toBe('proposed');expect(p.execution_mode).toBe('human_review_only');});
 it('rejects unsafe amounts, duplicate actions and allocations',()=>{expect(()=>policy({max_proposal_lamports:'01'})).toThrow('INVALID_LAMPORT_AMOUNT');expect(()=>policy({allowed_actions:['report','report']})).toThrow('INVALID_ALLOWED_ACTIONS');expect(()=>policy({other_recipients:[{address:PLATFORM,share_bps:8000}]})).toThrow('DUPLICATE_RECIPIENT');});
 it('never turns an eligible agent proposal into transaction authority',()=>{const p={proposal_id:'p1',agent_id:'agent_01',owner_id:'owner_01',economy_id:'economy_01',policy_version:1,action:'propose_treasury_spend',requested_lamports:'9',reason:'Consider infrastructure spending'};const result=api.evaluateEconomyProposal!(binding(),policy(),p,[]);expect(result.status).toBe('eligible_human_review');expect(result.can_sign).toBe(false);expect(result.can_execute).toBe(false);expect(Object.isFrozen(result)).toBe(true);});
 it.each([{revoked:true}, {approval_status:'proposed'}, {fee_basis:'total_trading_fees'}, {basis_confirmed:false}])('blocks revoked, unapproved, unsupported or unconfirmed policy %j',overrides=>{const p={proposal_id:'p1',agent_id:'agent_01',owner_id:'owner_01',economy_id:'economy_01',policy_version:1,action:'propose_fee_claim',requested_lamports:'0',reason:'Request fee distribution'};expect(api.evaluateEconomyProposal!(binding(),policy(overrides),p,[]).status).toBe('blocked');});
 it('checks owner, agent, version, action and individual/cumulative caps',()=>{const b=binding(),p=policy();const proposal={proposal_id:'p1',agent_id:b.agent_id,owner_id:b.owner_id,economy_id:b.economy_id,policy_version:1,action:'propose_treasury_spend',requested_lamports:'10',reason:'Consider spending'};expect(api.evaluateEconomyProposal!(b,p,{...proposal,requested_lamports:'11'},[]).reason).toBe('PROPOSAL_BUDGET_EXCEEDED');let audit:any[]=[];for(let i=0;i<2;i++)audit=api.recordEconomyProposal!(audit,api.evaluateEconomyProposal!(b,p,{...proposal,proposal_id:`p${i}`},audit));expect(api.evaluateEconomyProposal!(b,p,{...proposal,proposal_id:'p3'},audit).reason).toBe('RESERVED_BUDGET_EXCEEDED');expect(api.evaluateEconomyProposal!(b,p,{...proposal,owner_id:'other'},[]).reason).toBe('PROPOSAL_IDENTITY_MISMATCH');expect(api.evaluateEconomyProposal!(b,p,{...proposal,policy_version:2},[]).reason).toBe('POLICY_VERSION_MISMATCH');expect(api.evaluateEconomyProposal!(b,p,{...proposal,action:'sign_transaction'},[]).reason).toBe('ACTION_NOT_PERMITTED');});
 it('audits duplicates idempotently and rejects conflicting proposal IDs',()=>{const proposal={proposal_id:'p1',agent_id:'agent_01',owner_id:'owner_01',economy_id:'economy_01',policy_version:1,action:'report',requested_lamports:'0',reason:'Report treasury'};const item=api.evaluateEconomyProposal!(binding(),policy(),proposal,[]);const audit=api.recordEconomyProposal!([],item);expect(api.recordEconomyProposal!(audit,item)).toBe(audit);expect(()=>api.recordEconomyProposal!(audit,{...item,reason:'changed'})).toThrow('PROPOSAL_CONFLICT');});
});
describe('finalized source fee ledger',()=>{
 it('carries deterministic fractional lamport dust and reports actual receipts separately',()=>{const b=binding(),p=policy();let ledger=api.createEconomyLedger!(b,p);for(let i=0;i<5;i++)ledger=api.reconcileEconomyFee!(ledger,fee(`e${i}`,'1','0'));const report=api.economyTreasuryReport!(ledger,[]);expect(report.eligible_received_lamports).toBe('5');expect(report.platform_entitlement_lamports).toBe('1');expect(report.platform_received_lamports).toBe('0');expect(report.platform_outstanding_lamports).toBe('1');expect(report.fractional_entitlement_numerator).toBe('0');expect(report.remaining_received_lamports).toBe('5');expect(report.remaining_allocation).toBe('owner_policy_only');});
 it('is idempotent under replay and rejects changed receipt IDs and source coordinates',()=>{const ledger=api.createEconomyLedger!(binding(),policy());const next=api.reconcileEconomyFee!(ledger,fee());expect(api.reconcileEconomyFee!(next,fee())).toBe(next);expect(()=>api.reconcileEconomyFee!(next,{...fee(),eligible_received_lamports:'8'})).toThrow('FEE_RECEIPT_CONFLICT');expect(()=>api.reconcileEconomyFee!(next,{...fee('new'),transaction_signature:fee().transaction_signature})).toThrow('FEE_SOURCE_ALREADY_ACCOUNTED');});
 it.each([{status:'confirmed'},{source:'direct_creator_collect'},{mint_address:PLATFORM},{genesis_hash:'wrong'},{policy_version:2},{platform_received_lamports:'8'},{eligible_received_lamports:'-1'},{source_dust_lamports:'1'}])('rejects unfinalized, unattributable or inconsistent receipts %j',change=>{expect(()=>api.reconcileEconomyFee!(api.createEconomyLedger!(binding(),policy()),{...fee(),...change})).toThrow();});
 it('does not calculate a second 20% charge on SPAWN’s own share',()=>{let ledger=api.createEconomyLedger!(binding(),policy());ledger=api.reconcileEconomyFee!(ledger,fee('a','100','20'));const report=api.economyTreasuryReport!(ledger,[]);expect(report.platform_entitlement_lamports).toBe('20');expect(report.platform_received_lamports).toBe('20');expect(report.platform_outstanding_lamports).toBe('0');expect(Object.isFrozen(report)).toBe(true);expect(Object.isFrozen(ledger.receipts)).toBe(true);});
 it('works with amounts beyond JavaScript safe integers without precision loss',()=>{let ledger=api.createEconomyLedger!(binding(),policy());ledger=api.reconcileEconomyFee!(ledger,fee('big','90071992547409930','18014398509481986'));expect(api.economyTreasuryReport!(ledger,[]).platform_outstanding_lamports).toBe('0');});
});

describe('strict public economy contracts',()=>{
 it('rejects extra fields instead of retaining authority or secrets in records',()=>{expect(()=>api.createEconomyPolicy!({...policy(),secret_key:'never-store-this'})).toThrow('UNKNOWN_POLICY_FIELD');expect(()=>api.registerEconomy!([],{...association,private_key:'never-store-this'},receipt)).toThrow('UNKNOWN_ASSOCIATION_FIELD');});
 it('rejects omitted required fields in registerEconomy',()=>{
  for(const omitted of ['economy_id','agent_id','owner_id','launch_intent_id'] as const){
   const partial={...association} as Record<string,unknown>;
   delete partial[omitted];
   expect(()=>api.registerEconomy!([],partial,receipt)).toThrow(token.LaunchError);
  }
 });
 it('rejects non-object launch receipts and malformed receipt text fields with LaunchError',()=>{
  const catchErr=(fn:()=>unknown)=>{try{fn();return null;}catch(e){return e;}};
  for(const badLaunch of [null,undefined,[],'bad',123]){
   const err=catchErr(()=>api.registerEconomy!([],association,badLaunch));
   expect(err).toBeInstanceOf(token.LaunchError);
   expect((err as token.LaunchError).code).toBe('INVALID_LAUNCH_RECEIPT');
  }
  for(const patch of [{genesis_hash:'   '},{genesis_hash:'bad\nhash'},{genesis_hash:123},{transaction_signature:'   '},{transaction_signature:true}]){
   const err=catchErr(()=>api.registerEconomy!([],association,{...receipt,...patch}));
   expect(err).toBeInstanceOf(token.LaunchError);
   expect((err as token.LaunchError).code).toBe('INVALID_LAUNCH_RECEIPT');
  }
 });
 it('rejects empty or invalid platform_recipient and non-array recipients or actions with LaunchError',()=>{
  const catchErr=(fn:()=>unknown)=>{try{fn();return null;}catch(e){return e;}};
  const emptyRecipient=catchErr(()=>api.createEconomyPolicy!({economy_id:'e1',owner_id:'o1',version:1,platform_recipient:''}));
  expect(emptyRecipient).toBeInstanceOf(token.LaunchError);
  expect((emptyRecipient as token.LaunchError).code).toBe('INVALID_PUBLIC_KEY');
  const badPubkey=catchErr(()=>api.createEconomyPolicy!({economy_id:'e1',owner_id:'o1',version:1,platform_recipient:'not-a-pubkey'}));
  expect(badPubkey).toBeInstanceOf(token.LaunchError);
  expect((badPubkey as token.LaunchError).code).toBe('INVALID_PUBLIC_KEY');
  const badRecipients=catchErr(()=>api.createEconomyPolicy!({economy_id:'e1',owner_id:'o1',version:1,other_recipients:''}));
  expect(badRecipients).toBeInstanceOf(token.LaunchError);
  expect((badRecipients as token.LaunchError).code).toBe('INVALID_RECIPIENTS');
  const badActions=catchErr(()=>api.createEconomyPolicy!({economy_id:'e1',owner_id:'o1',version:1,allowed_actions:123}));
  expect(badActions).toBeInstanceOf(token.LaunchError);
  expect((badActions as token.LaunchError).code).toBe('INVALID_ALLOWED_ACTIONS');
 });
 it('requires exactly the source receipts actually credited and reports overpayment explicitly',()=>{let ledger=api.createEconomyLedger!(binding(),policy());ledger=api.reconcileEconomyFee!(ledger,fee('overpayment','100','21'));const report=api.economyTreasuryReport!(ledger,[]);expect(report.platform_outstanding_lamports).toBe('0');expect(report.platform_overpaid_lamports).toBe('1');});
});
