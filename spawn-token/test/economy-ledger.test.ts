import {describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {createEconomyLedger,createEconomyPolicy,economyTreasuryReport,reconcileEconomyFee} from '../src/economy-policy.js';
import {LaunchError} from '../src/metadata.js';
import type {EconomyBinding,EconomyLedger,FinalizedFeeReceipt} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const validBinding:EconomyBinding={
 economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01',
 network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',mint_address:MINT,creator_public_key:WALLET,
 launch_signature:'launch-sig',launch_slot:42,
};
const validPolicy=createEconomyPolicy({
 economy_id:validBinding.economy_id,owner_id:validBinding.owner_id,version:1,
 fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',
 platform_recipient:PLATFORM,other_recipients:[{address:WALLET,share_bps:8000}],
 allowed_actions:['report','propose_fee_claim','propose_fee_setup'],
 max_proposal_lamports:'100',max_reserved_lamports:'200',
});
function makeFee(overrides:Partial<FinalizedFeeReceipt>={}):FinalizedFeeReceipt{
 return {
  receipt_id:'r1',economy_id:validBinding.economy_id,network:validBinding.network,
  genesis_hash:validBinding.genesis_hash,mint_address:validBinding.mint_address,
  transaction_signature:'sig-r1',slot:50,event_index:0,status:'finalized',
  source:'pump_shared_creator_distribution',fee_basis:'creator_fees_received',
  eligible_received_lamports:'100',platform_received_lamports:'20',
  source_distributed_lamports:'100',source_dust_lamports:'0',policy_version:1,
  ...overrides,
 };
}

describe('economy ledger binding, slot, isolation, and treasury report invariants',()=>{
 it.each([
  null,undefined,[],'bad',
  {...validBinding,launch_slot:-1},
  {...validBinding,launch_slot:42.5},
  {...validBinding,network:'foreign'},
  {...validBinding,mint_address:'not-a-pubkey'},
  {...validBinding,creator_public_key:'not-a-pubkey'},
  {...validBinding,genesis_hash:'   '},
  {...validBinding,secret_key:'never-store'},
 ])('createEconomyLedger rejects malformed or extra-field binding %j with LaunchError',(badBinding)=>{
  expect(()=>createEconomyLedger(badBinding as any,validPolicy)).toThrow(LaunchError);
 });

 it('reconcileEconomyFee rejects malformed ledger bindings even when receipt fields match',()=>{
  const corruptSlotLedger:EconomyLedger={binding:{...validBinding,launch_slot:-10},policy:validPolicy,receipts:[]};
  expect(()=>reconcileEconomyFee(corruptSlotLedger,makeFee({slot:-1}))).toThrow('INVALID_ECONOMY_BINDING');

  const badMintLedger:EconomyLedger={binding:{...validBinding,mint_address:'not-a-pubkey'},policy:validPolicy,receipts:[]};
  expect(()=>reconcileEconomyFee(badMintLedger,makeFee({mint_address:'not-a-pubkey'}))).toThrow('INVALID_PUBLIC_KEY');

  const blankIdLedger:EconomyLedger={binding:{...validBinding,economy_id:'   '},policy:validPolicy,receipts:[]};
  expect(()=>reconcileEconomyFee(blankIdLedger,makeFee({economy_id:'   '}))).toThrow('INVALID_ECONOMY_BINDING');

  const unknownNetworkLedger={binding:{...validBinding,network:'foreign'},policy:validPolicy,receipts:[]} as unknown as EconomyLedger;
  expect(()=>reconcileEconomyFee(unknownNetworkLedger,makeFee({network:'foreign' as any}))).toThrow('INVALID_ECONOMY_BINDING');

  const extraBindingFieldLedger={binding:{...validBinding,secret_key:'drop'},policy:validPolicy,receipts:[]} as unknown as EconomyLedger;
  expect(()=>reconcileEconomyFee(extraBindingFieldLedger,makeFee())).toThrow('INVALID_ECONOMY_BINDING');
 });

 it('reconcileEconomyFee rejects negative receipt slot on a valid ledger',()=>{
  const ledger=createEconomyLedger({...validBinding,launch_slot:0},validPolicy);
  expect(()=>reconcileEconomyFee(ledger,makeFee({slot:-1}))).toThrow('INVALID_FEE_COORDINATES');
 });

 it('reconcileEconomyFee does not mutate caller-owned unfrozen ledger objects or retain unknown fields on append or replay',()=>{
  const mutableBinding={...validBinding};
  const mutableLedger={binding:mutableBinding,policy:{...validPolicy},receipts:[],secret_extra:'drop-me'} as unknown as EconomyLedger;
  const next=reconcileEconomyFee(mutableLedger,makeFee());
  expect(Object.isFrozen(mutableBinding)).toBe(false);
  expect('secret_extra' in next).toBe(false);
  expect(Object.isFrozen(next)).toBe(true);
  expect(reconcileEconomyFee(next,makeFee())).toBe(next);

  const replayBinding={...validBinding};
  const replayReceipt=makeFee();
  const replayLedger={binding:replayBinding,policy:{...validPolicy},receipts:[replayReceipt],extra:'x'} as unknown as EconomyLedger;
  const replayed=reconcileEconomyFee(replayLedger,makeFee());
  expect(replayed).not.toBe(replayLedger);
  expect(Object.isFrozen(replayed)).toBe(true);
  expect(Object.isFrozen(replayed.binding)).toBe(true);
  expect(Object.isFrozen(replayed.receipts)).toBe(true);
  expect(Object.isFrozen(replayed.receipts[0])).toBe(true);
  expect('extra' in replayed).toBe(false);
  expect(Object.isFrozen(replayLedger)).toBe(false);
  expect(Object.isFrozen(replayBinding)).toBe(false);
  expect(Object.isFrozen(replayReceipt)).toBe(false);

  const frozenWithExtra=Object.freeze({binding:Object.freeze({...validBinding}),policy:validPolicy,receipts:Object.freeze([Object.freeze(makeFee())]),extra:'x'}) as unknown as EconomyLedger;
  const cleanedReplay=reconcileEconomyFee(frozenWithExtra,makeFee());
  expect(cleanedReplay).not.toBe(frozenWithExtra);
  expect(Object.isFrozen(cleanedReplay)).toBe(true);
  expect('extra' in cleanedReplay).toBe(false);
 });

 it('economyTreasuryReport rejects malformed ledger bindings with LaunchError',()=>{
  for(const badBinding of [
   {...validBinding,mint_address:'not-a-pubkey'},
   {...validBinding,economy_id:'   '},
   {...validBinding,network:'foreign'},
   {...validBinding,launch_slot:-1},
   {...validBinding,secret_key:'never-store'},
  ]){
   const ledger={binding:badBinding,policy:validPolicy,receipts:[]} as unknown as EconomyLedger;
   expect(()=>economyTreasuryReport(ledger,[])).toThrow(LaunchError);
  }
 });

 it('reconcileEconomyFee rejects non-object ledger with LaunchError',()=>{
  expect(()=>reconcileEconomyFee(null as any,makeFee())).toThrow(LaunchError);
  expect(()=>reconcileEconomyFee({binding:validBinding,policy:validPolicy,receipts:null} as any,makeFee())).toThrow(LaunchError);
 });

 it('economyTreasuryReport rejects mismatched policy.platform_share_bps instead of misreporting 2000',()=>{
  const ledger={binding:validBinding,policy:{...validPolicy,platform_share_bps:5000},receipts:[makeFee()]} as unknown as EconomyLedger;
  expect(()=>economyTreasuryReport(ledger,[])).toThrow('INVALID_PLATFORM_SHARE');
 });

 it('economyTreasuryReport rejects receipts where platform_received exceeds eligible_received instead of emitting negative lamports',()=>{
  const ledger={
   binding:validBinding,
   policy:validPolicy,
   receipts:[makeFee({eligible_received_lamports:'10',platform_received_lamports:'15'})],
  };
  // The inconsistent receipt is stored, so the ledger is what reads as invalid.
  expect(()=>economyTreasuryReport(ledger,[])).toThrow('INVALID_ECONOMY_LEDGER');
 });

 it('a reloaded ledger whose stored receipt is not one the writer admits is refused as INVALID_ECONOMY_LEDGER by both readers',()=>{
  const next=makeFee({receipt_id:'r2',transaction_signature:'sig-r2',event_index:1});
  const broken:readonly [string,unknown][]=[
   ['null entry',null],
   ['unfinalized entry',makeFee({status:'confirmed' as never})],
   ['entry of another economy',makeFee({economy_id:'economy_02'})],
   ['entry of another mint',makeFee({mint_address:PLATFORM})],
   ['entry whose distribution does not add up',makeFee({source_distributed_lamports:'900'})],
   ['entry with platform above eligible',makeFee({eligible_received_lamports:'10',platform_received_lamports:'15'})],
   ['entry with policy version 0',makeFee({policy_version:0})],
   ['entry from a slot before launch',makeFee({slot:41})],
   ['entry with an extra field',{...makeFee(),memo:'drop'}],
  ];
  for(const [name,receipt] of broken){
   const ledger={binding:validBinding,policy:validPolicy,receipts:[receipt]} as unknown as EconomyLedger;
   expect(()=>economyTreasuryReport(ledger,[]),name).toThrow(LaunchError);
   expect(()=>economyTreasuryReport(ledger,[]),name).toThrow('INVALID_ECONOMY_LEDGER');
   expect(()=>reconcileEconomyFee(ledger,next),name).toThrow('INVALID_ECONOMY_LEDGER');
   // The stored ledger is checked before the submitted receipt, so a replay of the broken entry is not reported as its conflict.
   expect(()=>reconcileEconomyFee(ledger,makeFee()),name).toThrow('INVALID_ECONOMY_LEDGER');
  }
 });

 it('a reloaded ledger is refused when a stored receipt ID or source coordinate repeats',()=>{
  const next=makeFee({receipt_id:'r3',transaction_signature:'sig-r3',event_index:2});
  for(const receipts of [[makeFee(),makeFee({transaction_signature:'sig-r1b'})],[makeFee(),makeFee({receipt_id:'r2'})]]){
   const ledger={binding:validBinding,policy:validPolicy,receipts} as unknown as EconomyLedger;
   expect(()=>economyTreasuryReport(ledger,[])).toThrow('INVALID_ECONOMY_LEDGER');
   expect(()=>reconcileEconomyFee(ledger,next)).toThrow('INVALID_ECONOMY_LEDGER');
  }
 });

 it('a ledger the writer wrote still reloads, reports, replays and extends after a JSON round trip',()=>{
  let ledger=createEconomyLedger(validBinding,validPolicy);
  ledger=reconcileEconomyFee(ledger,makeFee());
  ledger=reconcileEconomyFee(ledger,makeFee({receipt_id:'r2',transaction_signature:'sig-r2',event_index:1}));
  const reloaded=JSON.parse(JSON.stringify(ledger)) as EconomyLedger;
  expect(economyTreasuryReport(reloaded,[])).toMatchObject({receipt_count:2,eligible_received_lamports:'200',platform_received_lamports:'40',platform_entitlement_lamports:'40'});
  expect(reconcileEconomyFee(reloaded,makeFee()).receipts).toHaveLength(2);
  expect(reconcileEconomyFee(reloaded,makeFee({receipt_id:'r3',transaction_signature:'sig-r3',event_index:2})).receipts).toHaveLength(3);
 });

 it('a stored receipt keeps the policy version it was admitted under when the policy moves on',()=>{
  const ledger=reconcileEconomyFee(createEconomyLedger(validBinding,validPolicy),makeFee());
  const rotated={...JSON.parse(JSON.stringify(ledger)),policy:{...validPolicy,version:2}} as EconomyLedger;
  expect(economyTreasuryReport(rotated,[])).toMatchObject({receipt_count:1,eligible_received_lamports:'100',platform_entitlement_lamports:'20'});
  const next=makeFee({receipt_id:'r2',transaction_signature:'sig-r2',event_index:1});
  expect(reconcileEconomyFee(rotated,{...next,policy_version:2}).receipts).toHaveLength(2);
  expect(()=>reconcileEconomyFee(rotated,next)).toThrow('FEE_IDENTITY_MISMATCH');
 });

 it('a stored receipt replays idempotently after the policy moves on',()=>{
  const ledger=reconcileEconomyFee(createEconomyLedger(validBinding,validPolicy),makeFee());
  const rotated={...JSON.parse(JSON.stringify(ledger)),policy:{...validPolicy,version:2}} as EconomyLedger;
  expect(reconcileEconomyFee(rotated,makeFee()).receipts).toHaveLength(1);
  expect(()=>reconcileEconomyFee(rotated,makeFee({eligible_received_lamports:'101'}))).toThrow('FEE_RECEIPT_CONFLICT');
  const next=makeFee({receipt_id:'r2',transaction_signature:'sig-r2',event_index:1});
  expect(()=>reconcileEconomyFee(rotated,next)).toThrow('FEE_IDENTITY_MISMATCH');
 });

 it('economyTreasuryReport rejects non-array audit or malformed ledger with LaunchError',()=>{
  const ledger=createEconomyLedger(validBinding,validPolicy);
  expect(()=>economyTreasuryReport(ledger,null as any)).toThrow(LaunchError);
  expect(()=>economyTreasuryReport(null as any,[])).toThrow(LaunchError);
 });
});
