import {beforeEach,describe,expect,it} from 'vitest';
import {PublicKey} from '@solana/web3.js';
import {BorshEventCoder,BorshCoder,type Idl} from '@coral-xyz/anchor';
import {PUMP_SDK,PUMP_PROGRAM_ID,PUMP_FEE_PROGRAM_ID,PUMP_AMM_PROGRAM_ID,PUMP_EVENT_AUTHORITY_PDA,feeSharingConfigPda,bondingCurvePda,pumpIdl} from '@pump-fun/pump-sdk';
import {NATIVE_MINT,TOKEN_PROGRAM_ID} from '@solana/spl-token';
import bs58 from 'bs58';
import * as token from '../src/index.js';
import {WALLET,MINT} from './fixtures.js';
const api=token as unknown as Record<string,(...args:any[])=>any>;
const PLATFORM=new PublicKey(new Uint8Array(32).fill(13)).toBase58();
const SIG=bs58.encode(new Uint8Array(64).fill(17));
const config=feeSharingConfigPda(new PublicKey(MINT)).toBase58();
const b={economy_id:'economy_01',agent_id:'agent_01',owner_id:'owner_01',launch_intent_id:'launch_01',network:'devnet',genesis_hash:'FAKE_GENESIS_DEVNET',mint_address:MINT,creator_public_key:WALLET,launch_signature:'launch-sig',launch_slot:42};
const p=()=>api.createEconomyPolicy!({economy_id:b.economy_id,owner_id:b.owner_id,version:1,fee_basis:'creator_fees_received',basis_confirmed:true,approval_status:'owner_approved',platform_recipient:PLATFORM,other_recipients:[{address:WALLET,share_bps:8000}],allowed_actions:['propose_fee_setup','propose_fee_claim'],max_proposal_lamports:'10000',max_reserved_lamports:'10000'});
const state=(overrides:Record<string,unknown>={})=>({...b,slot:45,creator_public_key:WALLET,phase:'bonding_curve',holder_rewards:false,cashback:false,mayhem:false,quote_mint:NATIVE_MINT.toBase58(),sharing_config:null,...overrides});
const sharing={version:2,status:'active',admin:WALLET,admin_revoked:true,shareholders:[{address:PLATFORM,share_bps:2000},{address:WALLET,share_bps:8000}]};
const req=(action='setup_fee_sharing')=>({plan_id:'plan_01',fee_payer:WALLET,action});
async function distribution(phase='bonding_curve'){return api.buildUnsignedEconomyPlan!(b,p(),state({phase,creator_public_key:config,sharing_config:sharing}),req('distribute_creator_fees'));}
async function observation(plan:any){
 const {BN}=await import('@coral-xyz/anchor');const t=new BorshCoder(pumpIdl as Idl).types;const body=t.encode('DistributeCreatorFeesEvent',{timestamp:new BN(1),mint:new PublicKey(MINT),bonding_curve:bondingCurvePda(new PublicKey(MINT)),sharing_config:new PublicKey(config),admin:new PublicKey(WALLET),shareholders:sharing.shareholders.map(x=>({address:new PublicKey(x.address),share_bps:x.share_bps})),distributed:new BN(100),quote_mint:NATIVE_MINT});
 const discriminator=pumpIdl.events.find(x=>x.name==='DistributeCreatorFeesEvent')!.discriminator;
 const data=Buffer.concat([Buffer.from([228,69,165,46,81,203,154,29]),Buffer.from(discriminator),body]);
 expect(new BorshEventCoder(pumpIdl as Idl).decode(data.subarray(8).toString('base64'))?.name).toBe('DistributeCreatorFeesEvent');
 return {slot:50,signatures:[SIG],fee_payer:WALLET,meta_err:null,network_fee_lamports:'5000',instructions:plan.instructions,inner_instructions:[{top_level_index:plan.instructions.length-1,program_id:PUMP_PROGRAM_ID.toBase58(),accounts:[PUMP_EVENT_AUTHORITY_PDA.toBase58()],data_base64:data.toString('base64')}],balances:[{address:PLATFORM,pre_lamports:'10000',post_lamports:'10020'},{address:WALLET,pre_lamports:'10000',post_lamports:'5080'}]};
}
const rpc=(tx:any,status:any={confirmation_status:'finalized',err:null,slot:50})=>({getGenesisHash:async()=>b.genesis_hash,getSignatureStatus:async()=>status,getFeeTransaction:async()=>tx});
beforeEach(()=>{for(const name of ['buildUnsignedEconomyPlan','verifyEconomyFeeReceipt','createEconomyRpcAdapter'])expect(api[name],name).toBeTypeOf('function');});
describe('official unsigned Pump fee route plans',()=>{
 it('builds create config then final V2 shares with real SDK data',async()=>{const plan=await api.buildUnsignedEconomyPlan!(b,p(),state(),req());expect(plan.instructions.map((x:any)=>x.program_id)).toEqual([PUMP_FEE_PROGRAM_ID.toBase58(),PUMP_FEE_PROGRAM_ID.toBase58()]);expect(plan.irreversible_admin_revocation).toBe(true);expect(plan.recipient_shares).toEqual(sharing.shareholders);expect(plan.can_execute).toBe(false);expect(plan.can_sign).toBe(false);expect(plan.warnings.join(' ')).toMatch(/pending.*current|old/i);expect(plan.plan_hash).toMatch(/^sha256:/);const direct=await PUMP_SDK.updateFeeSharesV2({authority:new PublicKey(WALLET),mint:new PublicKey(MINT),currentShareholders:[new PublicKey(WALLET)],newShareholders:[{address:new PublicKey(PLATFORM),shareBps:2000},{address:new PublicKey(WALLET),shareBps:8000}],quoteMint:NATIVE_MINT,quoteTokenProgram:TOKEN_PROGRAM_ID});expect(plan.instructions[1].data_base64).toBe(direct.data.toString('base64'));});
 it('includes the AMM consolidation only after actual graduation',async()=>{const curve=await distribution(),graduated=await distribution('graduated');expect(curve.instructions).toHaveLength(1);expect(graduated.instructions.map((x:any)=>x.program_id)).toEqual([PUMP_AMM_PROGRAM_ID.toBase58(),PUMP_PROGRAM_ID.toBase58()]);});
 it('does not assume a treasury or remaining allocation',async()=>{await expect(api.buildUnsignedEconomyPlan!(b,{...p(),platform_recipient:null},state(),req())).rejects.toThrow('PLATFORM_RECIPIENT_REQUIRED');await expect(api.buildUnsignedEconomyPlan!(b,{...p(),other_recipients:[]},state(),req())).rejects.toThrow('INCOMPLETE_RECIPIENT_ALLOCATION');});
 it.each([{genesis_hash:'wrong'},{slot:41},{holder_rewards:true},{cashback:true},{mayhem:true},{quote_mint:PLATFORM},{creator_public_key:PLATFORM}])('rejects unsafe state %j',async change=>{await expect(api.buildUnsignedEconomyPlan!(b,p(),state(change),req())).rejects.toThrow();});
 it('blocks updates to revoked admin and stale allocation assumptions',async()=>{await expect(api.buildUnsignedEconomyPlan!(b,p(),state({creator_public_key:config,sharing_config:sharing}),req())).rejects.toThrow('SHARING_ADMIN_REVOKED');await expect(api.buildUnsignedEconomyPlan!(b,p(),state({creator_public_key:config,sharing_config:{...sharing,shareholders:[{address:WALLET,share_bps:10000}]}}),req('distribute_creator_fees'))).rejects.toThrow('ONCHAIN_SHARE_POLICY_MISMATCH');});
 it('refuses non-cloneable plan inputs with a LaunchError, not a DataCloneError',async()=>{
  await expect(api.buildUnsignedEconomyPlan!({...b,sneaky:()=>{}},p(),state(),req())).rejects.toThrow('INVALID_ECONOMY_BINDING');
  await expect(api.buildUnsignedEconomyPlan!(b,p(),state({sneaky:()=>{}}),req())).rejects.toThrow('INVALID_CHAIN_STATE');
  await expect(api.buildUnsignedEconomyPlan!(b,p(),state(),{...req(),sneaky:()=>{}})).rejects.toThrow('INVALID_PLAN_REQUEST');
 });
});
describe('finalized official fee receipt reconciliation',()=>{
 it('verifies actual recipient lamports and offsets fee-payer network debit',async()=>{const plan=await distribution();const result=await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(await observation(plan)));expect(result.status).toBe('finalized');expect(result.receipt.eligible_received_lamports).toBe('100');expect(result.receipt.platform_received_lamports).toBe('20');expect(result.receipt.source_dust_lamports).toBe('0');expect(result.receipt.receipt_id).toContain(SIG);});
 it('preserves sub-lamport dust using actual credits rather than inventing payouts',async()=>{const plan=await distribution(),tx=await observation(plan);tx.balances[1]!.post_lamports='5079';const result=await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(tx));expect(result.receipt.eligible_received_lamports).toBe('99');expect(result.receipt.source_dust_lamports).toBe('1');});
 it('keeps pending/pruned/RPC-error observations inconclusive',async()=>{const plan=await distribution();expect((await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null))).status).toBe('inconclusive');expect((await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null,{confirmation_status:'confirmed',err:null,slot:50}))).status).toBe('confirmed');expect((await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,{...rpc(null),getGenesisHash:async()=>{throw Error('offline');}})).status).toBe('inconclusive');});
 it.each(['wrong_program','wrong_event_authority','extra_instruction','wrong_signature','negative_credit','wrong_slot','missing_event','wrong_genesis','plan_mutation'])('rejects %s',async change=>{let plan=await distribution();const tx=await observation(plan);let connection=rpc(tx);if(change==='wrong_program')tx.inner_instructions[0]!.program_id=PLATFORM;if(change==='wrong_event_authority')tx.inner_instructions[0]!.accounts=[PLATFORM];if(change==='extra_instruction')tx.instructions=[...tx.instructions,tx.instructions[0]];if(change==='wrong_signature')tx.signatures=[bs58.encode(new Uint8Array(64).fill(19))];if(change==='negative_credit')tx.balances[0]!.post_lamports='9999';if(change==='wrong_slot')tx.slot=51;if(change==='missing_event')tx.inner_instructions=[];if(change==='wrong_genesis')connection={...connection,getGenesisHash:async()=> 'wrong'};if(change==='plan_mutation')plan={...plan,fee_payer:PLATFORM};expect((await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,connection)).status).toBe('rejected');});
 it('never accepts a setup sweep as a finalized new-share distribution',async()=>{const plan=await api.buildUnsignedEconomyPlan!(b,p(),state(),req());expect((await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(await observation(plan)))).status).toBe('rejected');});
 it('marks finalized chain errors failed and never credits them',async()=>{const plan=await distribution();expect((await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null,{confirmation_status:'finalized',err:{Custom:1},slot:50}))).status).toBe('failed');});
 it.each(['!!!','',null as unknown as string])('surfaces INVALID_TRANSACTION_SIGNATURE on malformed signature %j',async(badSig)=>{
  const plan=await distribution();
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,badSig,rpc(null))).toEqual({status:'rejected',reason:'INVALID_TRANSACTION_SIGNATURE'});
 });
 it('preserves NON_FINALIZED_ERROR reason for unfinalized status errors',async()=>{
  const plan=await distribution();
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null,{confirmation_status:'confirmed',err:{Custom:1},slot:50}))).toEqual({status:'inconclusive',reason:'NON_FINALIZED_ERROR'});
 });
 it('rejects stale or invalid status slots before returning confirmed or failed',async()=>{
  const plan=await distribution();
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null,{confirmation_status:'confirmed',err:null,slot:-1}))).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null,{confirmation_status:'confirmed',err:null,slot:plan.observed_slot-1}))).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null,{confirmation_status:'finalized',err:{Custom:1},slot:plan.observed_slot-1}))).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
 });
 it('rejects missing or undefined status.err and transaction.meta_err and validates transaction slot before meta_err',async()=>{
  const plan=await distribution();
  const tx=await observation(plan);
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null,{confirmation_status:'finalized',slot:50}))).toEqual({status:'rejected',reason:'MALFORMED_FEE_TRANSACTION_OR_EVENT'});
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(null,{confirmation_status:'finalized',err:undefined,slot:50}))).toEqual({status:'rejected',reason:'MALFORMED_FEE_TRANSACTION_OR_EVENT'});
  const {meta_err:_omitted,...withoutMetaErr}=tx;
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc(withoutMetaErr))).toEqual({status:'rejected',reason:'MALFORMED_FEE_TRANSACTION_OR_EVENT'});
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc({...tx,meta_err:undefined}))).toEqual({status:'rejected',reason:'MALFORMED_FEE_TRANSACTION_OR_EVENT'});
  expect(await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,rpc({...tx,slot:51,meta_err:{Custom:1}}))).toEqual({status:'rejected',reason:'FINALITY_SLOT_MISMATCH'});
 });
 it('emits the captured verified statusSlot even if the adapter mutates its cached status object during getFeeTransaction',async()=>{
  const plan=await distribution();
  const tx=await observation(plan);
  const cachedStatus={confirmation_status:'finalized' as const,err:null,slot:50};
  const mutatingRpc={
   getGenesisHash:async()=>b.genesis_hash,
   getSignatureStatus:async()=>cachedStatus,
   getFeeTransaction:async()=>{cachedStatus.slot=999;return tx;},
  };
  const result=await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,mutatingRpc);
  expect(result.status).toBe('finalized');
  expect(result.receipt.slot).toBe(50);
 });
});

describe('existing configured RPC adapter',()=>{
 it('normalizes actual compiled message privileges and reconciles a finalized fee transaction',async()=>{
  const {Transaction,TransactionInstruction}=await import('@solana/web3.js');const plan=await distribution(),fixture=await observation(plan);
  const transaction=new Transaction({feePayer:new PublicKey(WALLET),recentBlockhash:new PublicKey(new Uint8Array(32).fill(11)).toBase58()});
  for(const ix of plan.instructions)transaction.add(new TransactionInstruction({programId:new PublicKey(ix.program_id),keys:ix.accounts.map((a:any)=>({pubkey:new PublicKey(a.public_key),isSigner:a.is_signer,isWritable:a.is_writable})),data:Buffer.from(ix.data_base64,'base64')}));
  const message=transaction.compileMessage(),keys=message.accountKeys;
  const balance=(address:string,field:'pre_lamports'|'post_lamports')=>Number(fixture.balances.find(x=>x.address===address)?.[field]??'10000');
  const fakeConnection={getGenesisHash:async()=>b.genesis_hash,getSignatureStatuses:async()=>({value:[{confirmationStatus:'finalized',err:null,slot:50}]}),getTransaction:async(_signature:string,config:any)=>{expect(config).toEqual({commitment:'finalized',maxSupportedTransactionVersion:0});return {slot:50,transaction:{message,signatures:[SIG]},meta:{err:null,fee:5000,preBalances:keys.map(x=>balance(x.toBase58(),'pre_lamports')),postBalances:keys.map(x=>balance(x.toBase58(),'post_lamports')),innerInstructions:[{index:0,instructions:[{programIdIndex:keys.findIndex(x=>x.equals(PUMP_PROGRAM_ID)),accounts:[keys.findIndex(x=>x.equals(PUMP_EVENT_AUTHORITY_PDA))],data:bs58.encode(Buffer.from(fixture.inner_instructions[0]!.data_base64,'base64'))}]}]}};}};
  const adapter=api.createEconomyRpcAdapter!(fakeConnection);expect(Object.keys(adapter).sort()).toEqual(['getFeeTransaction','getGenesisHash','getSignatureStatus']);const result=await api.verifyEconomyFeeReceipt!(b,p(),plan,SIG,adapter);expect(result.status).toBe('finalized');
 });
 it('treats unsafe RPC numeric balances as unavailable instead of rounded amounts',async()=>{const {Transaction,SystemProgram}=await import('@solana/web3.js');const message=new Transaction({feePayer:new PublicKey(WALLET),recentBlockhash:MINT}).add(SystemProgram.transfer({fromPubkey:new PublicKey(WALLET),toPubkey:new PublicKey(PLATFORM),lamports:1})).compileMessage();const connection={getTransaction:async()=>({slot:50,transaction:{message,signatures:[SIG]},meta:{err:null,fee:5000,preBalances:message.accountKeys.map((_,i)=>i===0?Number.MAX_SAFE_INTEGER+1:1),postBalances:message.accountKeys.map(()=>1),innerInstructions:[]}})};await expect(api.createEconomyRpcAdapter!(connection).getFeeTransaction(SIG)).rejects.toThrow('UNSAFE_RPC_LAMPORT_AMOUNT');});
});

describe('provider sharing-config status',()=>{
 it('refuses a paused fee-sharing config',async()=>{await expect(api.buildUnsignedEconomyPlan!(b,p(),state({creator_public_key:config,sharing_config:{...sharing,status:'paused'}}),req('distribute_creator_fees'))).rejects.toThrow('SHARING_CONFIG_NOT_ACTIVE');});
 it('refuses non-v2 sharing configs and missing sharing_config on distribution',async()=>{
  await expect(api.buildUnsignedEconomyPlan!(b,p(),state({creator_public_key:config,sharing_config:{...sharing,admin_revoked:false,version:3}}),req('setup_fee_sharing'))).rejects.toThrow('UNSUPPORTED_SHARING_CONFIG_VERSION');
  await expect(api.buildUnsignedEconomyPlan!(b,p(),state({creator_public_key:config,sharing_config:{...sharing,version:3}}),req('distribute_creator_fees'))).rejects.toThrow('UNSUPPORTED_SHARING_CONFIG_VERSION');
  await expect(api.buildUnsignedEconomyPlan!(b,p(),state({sharing_config:undefined}),req('distribute_creator_fees'))).rejects.toThrow('SHARING_CONFIG_REQUIRED');
 });
});
