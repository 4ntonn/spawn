import {describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {createEconomyLedger,createEconomyPolicy,economyTreasuryReport,reconcileEconomyFee} from '../src/economy-policy.js';
import type {EconomyBinding,FinalizedFeeReceipt} from '../src/economy/types.js';
import {MINT,WALLET} from './fixtures.js';

const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const binding:EconomyBinding={
 economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01',
 network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',mint_address:MINT,creator_public_key:WALLET,
 launch_signature:'launch-sig',launch_slot:42,
};
const policy=createEconomyPolicy({
 economy_id:binding.economy_id,owner_id:binding.owner_id,version:1,
 fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',
 platform_recipient:PLATFORM,other_recipients:[{address:WALLET,share_bps:8000}],
 allowed_actions:['report','propose_fee_claim','propose_fee_setup'],
 max_proposal_lamports:'100',max_reserved_lamports:'200',
});
// verifyEconomyFeeReceipt admits exactly one DistributeCreatorFeesEvent per
// transaction, so one signature is one distribution. Its event_index is the
// position in the flattened inner-instruction list, which shifts when a
// provider reports a different number of inner instructions before the event
// (e.g. the graduated transfer leg), and receipt_id embeds that index.
function fee(overrides:Partial<FinalizedFeeReceipt>={}):FinalizedFeeReceipt{
 return {
  receipt_id:'devnet:sig-r1:0',economy_id:binding.economy_id,network:binding.network,
  genesis_hash:binding.genesis_hash,mint_address:binding.mint_address,
  transaction_signature:'sig-r1',slot:50,event_index:0,status:'finalized',
  source:'pump_shared_creator_distribution',fee_basis:'creator_fees_received',
  eligible_received_lamports:'100',platform_received_lamports:'20',
  source_distributed_lamports:'100',source_dust_lamports:'0',policy_version:1,
  ...overrides,
 };
}

describe('reconcileEconomyFee replay of one distribution under a shifted event_index',()=>{
 it('does not count the same signature twice when only receipt_id/event_index moved',()=>{
  const ledger=reconcileEconomyFee(createEconomyLedger(binding,policy),fee());
  const replayed=reconcileEconomyFee(ledger,fee({receipt_id:'devnet:sig-r1:3',event_index:3}));
  expect(replayed.receipts).toHaveLength(1);
  const report=economyTreasuryReport(replayed,[]);
  expect(report.receipt_count).toBe(1);
  expect(report.eligible_received_lamports).toBe('100');
  expect(report.platform_received_lamports).toBe('20');
 });
 it('replays the same distribution re-verified under a later policy version at the same coordinate',()=>{
  // receipt_id embeds network, signature and event_index only, so
  // re-verification under policy v2 with the same inner-instruction layout
  // returns the stored receipt_id and coordinate with policy_version 2.
  // That is the same distribution, not a conflict: the shifted-coordinate
  // replay above already ignores the version it was re-verified under.
  const ledger=reconcileEconomyFee(createEconomyLedger(binding,policy),fee());
  const replayed=reconcileEconomyFee(ledger,fee({policy_version:2}));
  expect(replayed.receipts).toHaveLength(1);
  const report=economyTreasuryReport(replayed,[]);
  expect(report.receipt_count).toBe(1);
  expect(report.eligible_received_lamports).toBe('100');
  expect(report.platform_received_lamports).toBe('20');
 });
 it('still conflicts when a later-version claim at the stored receipt_id changes the amounts',()=>{
  const ledger=reconcileEconomyFee(createEconomyLedger(binding,policy),fee());
  expect(()=>reconcileEconomyFee(ledger,fee({
   policy_version:2,
   eligible_received_lamports:'200',platform_received_lamports:'40',
   source_distributed_lamports:'200',
  }))).toThrow('FEE_RECEIPT_CONFLICT');
 });
 it('refuses a second, different distribution claim for the same signature',()=>{
  const ledger=reconcileEconomyFee(createEconomyLedger(binding,policy),fee());
  expect(()=>reconcileEconomyFee(ledger,fee({
   receipt_id:'devnet:sig-r1:3',event_index:3,
   eligible_received_lamports:'200',platform_received_lamports:'40',
   source_distributed_lamports:'200',
  }))).toThrow('FEE_SOURCE_ALREADY_ACCOUNTED');
 });
});
