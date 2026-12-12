import {describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {NATIVE_MINT} from '@solana/spl-token';
import {createEconomyLedger,createEconomyPolicy,economyTreasuryReport,reconcileEconomyFee,registerEconomy} from '../src/economy-policy.js';
import {buildUnsignedEconomyPlan} from '../src/economy/pump.js';
import type {EconomyBinding,EconomyLedger,EconomyPolicy,FinalizedFeeReceipt} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

// A ledger written before #1048, when validateText had no zero-width rule at
// all: the writer accepted U+200B/U+2060/U+FEFF in binding and policy ids and
// stored them. #1048 made validateText refuse zero-width everywhere, so
// requireLedger now throws INVALID_ECONOMY_BINDING for that ledger and the
// whole ledger — treasury report, reconcile, unsigned plan — becomes
// unreadable. The stored audit entries were already fixed the same way
// (requireStoredAuditEntry reads with {zeroWidth:'stored'}); the binding,
// policy, and receipts are the stored readers this file covers.
const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const legacyBinding:EconomyBinding={
 economy_id:'economy\u200b01',agent_id:'agent\u206001',owner_id:'owner\ufeff01',launch_intent_id:'launch\u200b01',
 network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',mint_address:MINT,creator_public_key:WALLET,
 launch_signature:'launch-sig',launch_slot:42,
};
const legacyPolicy:EconomyPolicy={
 economy_id:'economy\u200b01',owner_id:'owner\ufeff01',version:1,
 fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',
 platform_recipient:PLATFORM,other_recipients:[{address:WALLET,share_bps:8000}],
 allowed_actions:['report','propose_fee_setup','propose_fee_claim'],max_proposal_lamports:'100',max_reserved_lamports:'200',
 revoked:false,platform_share_bps:2000,execution_mode:'human_review_only',
};
function fee(overrides:Partial<FinalizedFeeReceipt>={}):FinalizedFeeReceipt{
 return {
  receipt_id:'r1',economy_id:'economy\u200b01',network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',
  mint_address:MINT,transaction_signature:'sig-r1',slot:50,event_index:0,status:'finalized',
  source:'pump_shared_creator_distribution',fee_basis:'creator_fees_received',
  eligible_received_lamports:'100',platform_received_lamports:'20',source_distributed_lamports:'100',
  source_dust_lamports:'0',policy_version:1,...overrides,
 };
}
const legacyLedger:EconomyLedger=JSON.parse(JSON.stringify({
 binding:legacyBinding,policy:legacyPolicy,receipts:[fee()],
})) as EconomyLedger;
const next=fee({receipt_id:'r2',transaction_signature:'sig-r2',event_index:1});

describe('a ledger stored before #1048 with zero-width ids',()=>{
 it('still reports its treasury',()=>{
  expect(economyTreasuryReport(legacyLedger,[])).toMatchObject({
   receipt_count:1,eligible_received_lamports:'100',platform_entitlement_lamports:'20',
  });
 });

 it('still reconciles a new receipt',()=>{
  const extended=reconcileEconomyFee(legacyLedger,next);
  expect(extended.receipts).toHaveLength(2);
  expect(economyTreasuryReport(extended,[]).receipt_count).toBe(2);
 });

 it('still reports a treasury whose stored receipt id carries zero-width',()=>{
  const stored=JSON.parse(JSON.stringify(legacyLedger)) as EconomyLedger;
  stored.receipts=[fee({receipt_id:'r\u200b1'})];
  expect(economyTreasuryReport(stored,[])).toMatchObject({receipt_count:1});
 });

 it('still refuses a new receipt with a zero-width id',()=>{
  expect(()=>reconcileEconomyFee(legacyLedger,fee({receipt_id:'r\u200b2',transaction_signature:'sig-r2',event_index:1}))).toThrow('INVALID_RECEIPT_ID');
 });

 it('still builds an unsigned plan from its binding and policy',async()=>{
  const state={...legacyBinding,slot:45,creator_public_key:WALLET,phase:'bonding_curve' as const,
   holder_rewards:false as const,cashback:false as const,mayhem:false as const,quote_mint:NATIVE_MINT.toBase58(),sharing_config:null};
  const plan=await buildUnsignedEconomyPlan(legacyBinding,legacyPolicy,state,
   {plan_id:'plan_01',fee_payer:WALLET,action:'setup_fee_sharing'});
  expect(plan.economy_id).toBe('economy\u200b01');
  expect(plan.instructions).toHaveLength(2);
 });

 it('still refuses a new binding or policy with zero-width ids',()=>{
  expect(()=>createEconomyLedger(legacyBinding,legacyPolicy)).toThrow('INVALID_ECONOMY_BINDING');
  expect(()=>createEconomyPolicy(legacyPolicy)).toThrow('INVALID_ECONOMY_ID');
  expect(()=>registerEconomy([],{economy_id:'economy\u200b02',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01'},
   {status:'finalized',intent_id:'launch_01',slot:42,mint_address:MINT,creator_public_key:WALLET,
    network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',transaction_signature:'launch-sig'} as never)).toThrow('INVALID_ECONOMY_ID');
 });

 it('still refuses a stored binding with a lone surrogate',()=>{
  const bad=JSON.parse(JSON.stringify(legacyLedger)) as EconomyLedger;
  bad.binding={...bad.binding,economy_id:'economy\ud80001'};
  bad.policy={...bad.policy,economy_id:'economy\ud80001'};
  expect(()=>economyTreasuryReport(bad,[])).toThrow('INVALID_ECONOMY_BINDING');
 });
});
