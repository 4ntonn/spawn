import {describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {economyTreasuryReport,evaluateEconomyProposal,recordEconomyProposal} from '../src/economy-policy.js';
import {createEconomyReadOnlyService,type EconomyReadOnlyConnection} from '../src/economy/read-only-service.js';
import type {EconomyBinding,EconomyLedger,EconomyPolicy,EconomyProposal,EvaluatedEconomyProposal} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

// #1106 made requireLedger and buildUnsignedEconomyPlan read a binding and
// policy written before #1048 (044efdb) with the zero-width rule of their
// writer. The same stored binding and policy also reach evaluateEconomyProposal,
// recordEconomyProposal (through the evaluated proposal, which copies the
// binding ids) and the /economy/state read. Those three still used the strict
// rule, so a legacy economy could report and plan but never propose again.
//
// The rows below are what the real writer at 8fbcf1b (parent of 044efdb)
// stored: registerEconomy -> createEconomyPolicy -> createEconomyLedger ->
// evaluateEconomyProposal -> recordEconomyProposal. At that commit the same
// writer then evaluated p2 as eligible_human_review and p3 as
// blocked/RESERVED_BUDGET_EXCEEDED, and recorded both (3 entries).
const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
type Ids={economy_id:string;agent_id:string;owner_id:string};
const variants:[string,Ids][]=[
 ['every id',{economy_id:'economy\u200b01',agent_id:'agent\u206001',owner_id:'owner\ufeff01'}],
 ['economy_id only',{economy_id:'economy\u200b01',agent_id:'agent_01',owner_id:'owner_01'}],
 ['owner_id only',{economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner\ufeff01'}],
 ['agent_id only',{economy_id:'economy_01',agent_id:'agent\u206001',owner_id:'owner_01'}],
 ['ids of only zero-width characters',{economy_id:'\u200b',agent_id:'\u2060',owner_id:'\u200b\u2060'}],
];
function stored(ids:Ids):{binding:EconomyBinding;policy:EconomyPolicy;audit:EvaluatedEconomyProposal[]}{
 return JSON.parse(JSON.stringify({
  binding:{...ids,launch_intent_id:'launch_01',network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',mint_address:MINT,creator_public_key:WALLET,launch_signature:'launch-sig',launch_slot:42},
  policy:{economy_id:ids.economy_id,owner_id:ids.owner_id,version:1,fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',platform_recipient:PLATFORM,other_recipients:[{address:WALLET,share_bps:8000}],allowed_actions:['report','propose_fee_setup','propose_fee_claim'],max_proposal_lamports:'100',max_reserved_lamports:'200',revoked:false,platform_share_bps:2000,execution_mode:'human_review_only'},
  audit:[{proposal:{proposal_id:'p1',agent_id:ids.agent_id,owner_id:ids.owner_id,economy_id:ids.economy_id,policy_version:1,action:'propose_fee_claim',requested_lamports:'50',reason:'claim fees'},status:'eligible_human_review',reason:'HUMAN_REVIEW_REQUIRED',can_sign:false,can_execute:false}],
 }));
}
const proposal=(b:EconomyBinding,proposal_id:string,requested_lamports:string):EconomyProposal=>({proposal_id,agent_id:b.agent_id,owner_id:b.owner_id,economy_id:b.economy_id,policy_version:1,action:'propose_fee_claim',requested_lamports:requested_lamports as `${bigint}`,reason:'claim fees'});

describe('an economy stored before #1048 with zero-width ids',()=>{
 it('uses the rows the writer at 8fbcf1b stored, byte for byte',()=>{
  // JSON.stringify output of that writer (registerEconomy, createEconomyPolicy, recordEconomyProposal).
  const s=stored(variants[0]![1]);
  expect(JSON.stringify(s.binding)).toBe('{"economy_id":"economy\u200b01","agent_id":"agent\u206001","owner_id":"owner\ufeff01","launch_intent_id":"launch_01","network":"devnet","genesis_hash":"FAKE_GENESIS_DEVNET","mint_address":"cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN","creator_public_key":"US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx","launch_signature":"launch-sig","launch_slot":42}');
  expect(JSON.stringify(s.policy)).toBe('{"economy_id":"economy\u200b01","owner_id":"owner\ufeff01","version":1,"fee_basis":"creator_fees_received","basis_confirmed":true,"approval_status":"owner_approved","platform_recipient":"swqrv48gsrwpBFbftEwnP2vB4jckpvfGJfXkwaniLCC","other_recipients":[{"address":"US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx","share_bps":8000}],"allowed_actions":["report","propose_fee_setup","propose_fee_claim"],"max_proposal_lamports":"100","max_reserved_lamports":"200","revoked":false,"platform_share_bps":2000,"execution_mode":"human_review_only"}');
  expect(JSON.stringify(s.audit)).toBe('[{"proposal":{"proposal_id":"p1","agent_id":"agent\u206001","owner_id":"owner\ufeff01","economy_id":"economy\u200b01","policy_version":1,"action":"propose_fee_claim","requested_lamports":"50","reason":"claim fees"},"status":"eligible_human_review","reason":"HUMAN_REVIEW_REQUIRED","can_sign":false,"can_execute":false}]');
 });

 it.each(variants)('still evaluates and records new proposals (%s)',(_label,ids)=>{
  const {binding,policy,audit}=stored(ids);
  const p2=evaluateEconomyProposal(binding,policy,proposal(binding,'p2','60'),audit);
  expect([p2.status,p2.reason]).toEqual(['eligible_human_review','HUMAN_REVIEW_REQUIRED']);
  const audit2=recordEconomyProposal(audit,p2);
  expect(audit2).toHaveLength(2);
  // The recorded p2 counts toward the reserved budget: 50 + 60 + 100 > 200.
  const p3=evaluateEconomyProposal(binding,policy,proposal(binding,'p3','100'),audit2);
  expect([p3.status,p3.reason]).toEqual(['blocked','RESERVED_BUDGET_EXCEEDED']);
  const audit3=recordEconomyProposal(audit2,p3);
  expect(audit3).toHaveLength(3);
  const ledger:EconomyLedger=JSON.parse(JSON.stringify({binding,policy,receipts:[]}));
  expect(economyTreasuryReport(ledger,audit3)).toMatchObject({proposal_count:3,blocked_proposal_count:1});
 });

 it('still reads the chain state of its stored binding',async()=>{
  const {binding}=stored(variants[0]![1]);
  const connection={getGenesisHash:async()=>binding.genesis_hash,getSignatureStatuses:async()=>({value:[]}),getTransaction:async()=>null,
   getMultipleAccountsInfoAndContext:async()=>({context:{slot:50},value:[null,null,null,null]})} as unknown as EconomyReadOnlyConnection;
  const service=createEconomyReadOnlyService(connection,{devnet:binding.genesis_hash});
  const response=await service.fetch(new Request('https://fixture.internal/economy/state',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({binding})}));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({data:null});
 });

 it('still refuses zero-width characters in the proposal id, action and reason code of a new item',()=>{
  const {binding,policy,audit}=stored(variants[0]![1]);
  expect(()=>evaluateEconomyProposal(binding,policy,proposal(binding,'p\u200b2','60'),audit)).toThrow('INVALID_PROPOSAL_ID');
  const p2=evaluateEconomyProposal(binding,policy,proposal(binding,'p2','60'),audit);
  expect(()=>recordEconomyProposal(audit,{...p2,proposal:{...p2.proposal,proposal_id:'p\u200b2'}})).toThrow('INVALID_PROPOSAL_ID');
  expect(()=>recordEconomyProposal(audit,{...p2,proposal:{...p2.proposal,action:'propose\u200b_fee_claim' as never}})).toThrow('INVALID_EVALUATED_PROPOSAL');
  expect(()=>recordEconomyProposal(audit,{...p2,reason:'HUMAN_REVIEW\u200b_REQUIRED'})).toThrow('INVALID_EVALUATED_PROPOSAL');
 });

 it('still refuses a stored id with a lone surrogate',()=>{
  const {binding,policy,audit}=stored({economy_id:'economy\ud80001',agent_id:'agent_01',owner_id:'owner_01'});
  expect(()=>evaluateEconomyProposal(binding,policy,proposal(binding,'p2','60'),audit)).toThrow('INVALID_ECONOMY_ID');
  const legacy=stored(variants[0]![1]);
  const p2=evaluateEconomyProposal(legacy.binding,legacy.policy,proposal(legacy.binding,'p2','60'),legacy.audit);
  expect(()=>recordEconomyProposal(legacy.audit,{...p2,proposal:{...p2.proposal,agent_id:'agent\ud80001'}})).toThrow('INVALID_EVALUATED_PROPOSAL');
 });
});
