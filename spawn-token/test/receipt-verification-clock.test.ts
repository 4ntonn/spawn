import { describe,expect,it } from 'vitest';
import { PublicKey,Keypair,Transaction,type AccountInfo } from '@solana/web3.js';
import { BorshAccountsCoder,type Idl, BN } from '@coral-xyz/anchor';
import { MintLayout,TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { pumpIdl,bondingCurvePda,PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import vm from 'node:vm';
import { prepareLaunch } from '../src/launch.js';
import * as candidate from '../src/receipt.js';
import type { PreparedLaunch,ReceiptRpc,ReceiptResult,Clock } from '../src/types.js';
import { input,rpc,clock } from './fixtures.js';
const api=candidate as unknown as {
 verifyLaunchReceipt(launch:PreparedLaunch,signature:string,rpc:ReceiptRpc,clock?:Clock):Promise<ReceiptResult>;
};
// Public synthetic test vector keys with fake genesis. Never network-used or user credentials.
const wallet=Keypair.fromSeed(new Uint8Array(32).fill(17)),mint=Keypair.fromSeed(new Uint8Array(32).fill(19));
const account=(data:Buffer,owner:PublicKey):AccountInfo<Buffer>=>({data,owner,executable:false,lamports:2000000,rentEpoch:0});
const fixture=async(overrides:Partial<ReceiptRpc>={})=>{
 const launch=await prepareLaunch({...input,wallet_public_key:wallet.publicKey.toBase58(),mint_address:mint.publicKey.toBase58()},rpc(),clock);
 const tx=Transaction.from(Buffer.from(launch.unsigned_transaction_base64,'base64'));tx.partialSign(wallet,mint);
 const signature=bs58.encode(tx.signature!);
 const mintData=Buffer.alloc(166);MintLayout.encode({mintAuthorityOption:0,mintAuthority:PublicKey.default,supply:1000000000000000n,decimals:6,isInitialized:true,freezeAuthorityOption:0,freezeAuthority:PublicKey.default},mintData);mintData[165]=1;
 const fields=(pumpIdl.types.find(t=>t.name==='BondingCurve')!.type as any).fields;
 const curveRecord:Record<string,unknown>=Object.fromEntries(fields.map((f:any)=>[f.name,f.type==='bool'?false:f.type==='pubkey'?PublicKey.default:new BN(0)]));curveRecord.creator=wallet.publicKey;
 const curveData=await new BorshAccountsCoder(pumpIdl as Idl).encode('BondingCurve',curveRecord);
 const curve=bondingCurvePda(mint.publicKey).toBase58();
 const provider:ReceiptRpc={getGenesisHash:async()=>launch.expected_genesis_hash,getSignatureStatus:async()=>({confirmation_status:'finalized',err:null,slot:123}),getTransaction:async()=>({message_base64:launch.unsigned_message_base64,signatures:tx.signatures.map(s=>bs58.encode(s.signature!)),meta_err:null,slot:123}),getAccount:async address=>address===launch.mint_address?account(mintData,TOKEN_2022_PROGRAM_ID):address===curve?account(curveData,PUMP_PROGRAM_ID):null,...overrides};
 return {launch,signature,provider};
};
describe('verifyLaunchReceipt reads its clock the way prepareLaunch does',()=>{
 it('accepts a valid Date from another realm instead of rejecting the finalized receipt',async()=>{
  const OtherDate=vm.runInNewContext('Date') as typeof Date;
  const crossRealm=new OtherDate('2026-10-04T00:00:00.000Z');
  expect(crossRealm instanceof Date).toBe(false);
  expect(Number.isFinite(crossRealm.getTime())).toBe(true);
  const f=await fixture();
  const result=await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,{now:()=>crossRealm} as unknown as Clock);
  expect(result.status).toBe('finalized');
  if(result.status!=='finalized')throw new Error('missing receipt');
  expect(result.receipt.verified_at).toBe('2026-10-04T00:00:00.000Z');
 });
 it('still refuses malformed clocks with INVALID_VERIFICATION_CLOCK',async()=>{
  const f=await fixture();
  for(const badClock of [null,{}, {now:'2026-10-04T00:00:00.000Z'}, {now:()=>Date.parse('2026-10-04T00:00:00.000Z')}, {now:()=>'2026-10-04T00:00:00.000Z'}, {now:()=>new Date(Number.NaN)}]){
   expect(await api.verifyLaunchReceipt(f.launch,f.signature,f.provider,badClock as unknown as Clock)).toEqual({status:'rejected',reason:'INVALID_VERIFICATION_CLOCK'});
  }
 });
});
