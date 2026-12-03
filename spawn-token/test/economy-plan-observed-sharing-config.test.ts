import {describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {feeSharingConfigPda} from '@pump-fun/pump-sdk';
import {NATIVE_MINT} from '@solana/spl-token';
import {buildUnsignedEconomyPlan,createEconomyPolicy} from '../src/index.js';
import type {EconomyBinding,EconomyChainState} from '../src/economy/types.js';
import {WALLET,MINT} from './fixtures.js';

const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const config=feeSharingConfigPda(new PublicKey(MINT)).toBase58();
const binding:EconomyBinding={
 economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01',
 network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',mint_address:MINT,creator_public_key:WALLET,
 launch_signature:'launch-sig',launch_slot:42,
};
const policy=createEconomyPolicy({
 economy_id:binding.economy_id,owner_id:binding.owner_id,version:1,fee_basis:'creator_fees_received',
 basis_confirmed:true,approval_status:'owner_approved',platform_recipient:PLATFORM,
 other_recipients:[{address:WALLET,share_bps:8000}],allowed_actions:['propose_fee_setup','propose_fee_claim'],
 max_proposal_lamports:'10000',max_reserved_lamports:'10000',
});
const observed={version:2,status:'active' as const,admin:WALLET,admin_revoked:false,shareholders:[{address:WALLET,share_bps:10000}]};
const state=(sharing_config:unknown):EconomyChainState=>({
 network:binding.network,genesis_hash:binding.genesis_hash,slot:45,mint_address:binding.mint_address,
 creator_public_key:sharing_config===null?WALLET:config,phase:'bonding_curve',holder_rewards:false,cashback:false,mayhem:false,
 quote_mint:NATIVE_MINT.toBase58(),sharing_config:sharing_config as EconomyChainState['sharing_config'],
});
const setup=(sharing_config:unknown)=>buildUnsignedEconomyPlan(binding,policy,state(sharing_config),{plan_id:'plan_01',fee_payer:WALLET,action:'setup_fee_sharing'});
const distribute=(sharing_config:unknown)=>buildUnsignedEconomyPlan(binding,policy,state(sharing_config),{plan_id:'plan_02',fee_payer:WALLET,action:'distribute_creator_fees'});
const {admin:_admin,...withoutAdmin}=observed;
const {shareholders:_shareholders,...withoutShareholders}=observed;

describe('setup_fee_sharing reads an observed sharing config as it is',()=>{
 it.each([
  ['without an admin',withoutAdmin],
  ['with a null admin',{...observed,admin:null}],
 ])('refuses a sharing config %s instead of planning the update under the creator',async(_name,sharing)=>{
  await expect(setup(sharing)).rejects.toThrow('SHARING_ADMIN_NOT_OWNER_CREATOR');
 });

 it.each([
  ['without a shareholder list',withoutShareholders],
  ['with a null shareholder list',{...observed,shareholders:null}],
 ])('refuses a sharing config %s instead of assuming the creator holds the full share',async(_name,sharing)=>{
  await expect(setup(sharing)).rejects.toThrow('INVALID_RECIPIENTS');
 });

 it('still defaults the creator and its full share when no sharing config exists, and reads a complete one',async()=>{
  const fresh=await setup(null);
  expect(fresh.instructions).toHaveLength(2);
  const existing=await setup(observed);
  expect(existing.instructions).toHaveLength(1);
  expect(existing.irreversible_admin_revocation).toBe(true);
  expect(existing.instructions[0]!.accounts.some(account=>account.public_key===WALLET&&account.is_signer)).toBe(true);
 });
});

describe('distribute_creator_fees validates observed sharing config shareholders before comparing',()=>{
 it.each([
  ['without a shareholder list',withoutShareholders,'INVALID_RECIPIENTS'],
  ['with a null shareholder list',{...observed,shareholders:null},'INVALID_RECIPIENTS'],
  ['with an invalid shareholder public key',{...observed,shareholders:[{address:'not-a-pubkey',share_bps:10000}]},'INVALID_PUBLIC_KEY'],
  ['with an unknown shareholder field',{...observed,shareholders:[{address:PLATFORM,share_bps:2000,extra:true},{address:WALLET,share_bps:8000}]},'UNKNOWN_RECIPIENT_FIELD'],
 ])('rejects a sharing config %s with %s',async(_name,sharing,code)=>{
  await expect(distribute(sharing)).rejects.toMatchObject({name:'LaunchError',code});
 });
});
