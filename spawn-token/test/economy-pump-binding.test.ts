import {describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {feeSharingConfigPda} from '@pump-fun/pump-sdk';
import {NATIVE_MINT} from '@solana/spl-token';
import {buildUnsignedEconomyPlan,createEconomyPolicy} from '../src/index.js';
import type {EconomyBinding,EconomyChainState} from '../src/economy/types.js';
import {WALLET,MINT} from './fixtures.js';

const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const ZERO_PUBKEY=PublicKey.default.toBase58();
const config=feeSharingConfigPda(new PublicKey(MINT)).toBase58();

const baseBinding:EconomyBinding={
 economy_id:'economy_01',
 agent_id:'agent_01',
 owner_id:'owner_01',
 launch_intent_id:'launch_01',
 network:'devnet',
 genesis_hash:'FAKE_GENESIS_DEVNET',
 mint_address:MINT,
 creator_public_key:WALLET,
 launch_signature:'launch-sig',
 launch_slot:42,
};

const policy=()=>createEconomyPolicy({
 economy_id:baseBinding.economy_id,
 owner_id:baseBinding.owner_id,
 version:1,
 fee_basis:'creator_fees_received',
 basis_confirmed:true,
 approval_status:'owner_approved',
 platform_recipient:PLATFORM,
 other_recipients:[{address:WALLET,share_bps:8000}],
 allowed_actions:['propose_fee_setup','propose_fee_claim'],
 max_proposal_lamports:'10000',
 max_reserved_lamports:'10000',
});

const sharing={
 version:2,
 status:'active' as const,
 admin:WALLET,
 admin_revoked:true,
 shareholders:[{address:PLATFORM,share_bps:2000},{address:WALLET,share_bps:8000}],
};

const distState=(overrides:Partial<EconomyChainState>={}):EconomyChainState=>({
 network:baseBinding.network,
 genesis_hash:baseBinding.genesis_hash,
 slot:45,
 mint_address:baseBinding.mint_address,
 creator_public_key:config,
 phase:'bonding_curve',
 holder_rewards:false,
 cashback:false,
 mayhem:false,
 quote_mint:NATIVE_MINT.toBase58(),
 sharing_config:sharing,
 ...overrides,
});

describe('buildUnsignedEconomyPlan binding validation',()=>{
 it('rejects negative or non-integer binding.launch_slot',async()=>{
  await expect(
   buildUnsignedEconomyPlan({...baseBinding,launch_slot:-1},policy(),distState({slot:0}),{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees'})
  ).rejects.toThrow('INVALID_ECONOMY_BINDING');
  await expect(
   buildUnsignedEconomyPlan({...baseBinding,launch_slot:1.5},policy(),distState({slot:45}),{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees'})
  ).rejects.toThrow('INVALID_ECONOMY_BINDING');
 });

 it('rejects default zero public key in binding.mint_address or binding.creator_public_key',async()=>{
  const zeroConfig=feeSharingConfigPda(PublicKey.default).toBase58();
  await expect(
   buildUnsignedEconomyPlan({...baseBinding,mint_address:ZERO_PUBKEY},policy(),distState({mint_address:ZERO_PUBKEY,creator_public_key:zeroConfig}),{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees'})
  ).rejects.toThrow('INVALID_PUBLIC_KEY');
  await expect(
   buildUnsignedEconomyPlan({...baseBinding,creator_public_key:ZERO_PUBKEY},policy(),distState(),{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees'})
  ).rejects.toThrow('INVALID_PUBLIC_KEY');
 });

 it('rejects blank identity fields or unknown fields on binding',async()=>{
  await expect(
   buildUnsignedEconomyPlan({...baseBinding,genesis_hash:''},policy(),distState({genesis_hash:''}),{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees'})
  ).rejects.toThrow('INVALID_ECONOMY_BINDING');
  await expect(
   buildUnsignedEconomyPlan({...baseBinding,agent_id:''},policy(),distState(),{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees'})
  ).rejects.toThrow('INVALID_ECONOMY_BINDING');
  await expect(
   buildUnsignedEconomyPlan({...baseBinding,extra_field:'injected'} as unknown as EconomyBinding,policy(),distState(),{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees'})
  ).rejects.toThrow('INVALID_ECONOMY_BINDING');
 });

 it('fails closed when setup_fee_sharing sees non-boolean or missing admin_revoked on sharing_config',async()=>{
  await expect(
   buildUnsignedEconomyPlan(
    baseBinding,
    policy(),
    distState({sharing_config:{...sharing,admin_revoked:undefined as unknown as boolean}}),
    {plan_id:'plan_01',fee_payer:WALLET,action:'setup_fee_sharing'}
   )
  ).rejects.toThrow('SHARING_ADMIN_REVOKED');
 });

 it('requires explicit null or plain-object sharing_config before entering setup_fee_sharing',async()=>{
  const freshSetupState=distState({creator_public_key:WALLET,sharing_config:null});
  const plan=await buildUnsignedEconomyPlan(baseBinding,policy(),freshSetupState,{plan_id:'plan_01',fee_payer:WALLET,action:'setup_fee_sharing'});
  expect(plan.action).toBe('setup_fee_sharing');
  expect(plan.instructions).toHaveLength(2);

  const {sharing_config:_omitted,...missingSharing}=freshSetupState;
  await expect(
   buildUnsignedEconomyPlan(baseBinding,policy(),missingSharing as unknown as EconomyChainState,{plan_id:'plan_01',fee_payer:WALLET,action:'setup_fee_sharing'})
  ).rejects.toThrow('SHARING_CONFIG_REQUIRED');

  await expect(
   buildUnsignedEconomyPlan(baseBinding,policy(),{...freshSetupState,sharing_config:undefined} as unknown as EconomyChainState,{plan_id:'plan_01',fee_payer:WALLET,action:'setup_fee_sharing'})
  ).rejects.toThrow('SHARING_CONFIG_REQUIRED');

  for(const badSharing of [false,0,'',[],'active']){
   await expect(
    buildUnsignedEconomyPlan(baseBinding,policy(),{...freshSetupState,sharing_config:badSharing} as unknown as EconomyChainState,{plan_id:'plan_01',fee_payer:WALLET,action:'setup_fee_sharing'})
   ).rejects.toThrow('INVALID_SHARING_CONFIG');
  }
 });

 it('rejects non-object/array state and extra request fields',async()=>{
  for(const badState of [null,[]]){
   await expect(
    buildUnsignedEconomyPlan(baseBinding,policy(),badState as unknown as EconomyChainState,{plan_id:'plan_01',fee_payer:WALLET,action:'setup_fee_sharing'})
   ).rejects.toThrow('INVALID_CHAIN_STATE');
  }
  await expect(
   buildUnsignedEconomyPlan(baseBinding,policy(),distState(),{plan_id:'plan_01',fee_payer:WALLET,action:'distribute_creator_fees',extra:'injected'} as unknown as {plan_id:string;fee_payer:string;action:'distribute_creator_fees'})
  ).rejects.toThrow('INVALID_PLAN_REQUEST');
 });
});
