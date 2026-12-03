import {describe,expect,it} from 'vitest';
import {Keypair} from '@solana/web3.js';
import {createWalletBridge} from '../src/wallet.js';
import {prepareLaunch} from '../src/launch.js';
import type {Clock} from '../src/types.js';
import {input,rpc,clock,now} from './fixtures.js';
// Explicitly public synthetic fixture vectors. No user wallet/mint/network involved.
const wallet=Keypair.fromSeed(new Uint8Array(32).fill(17)),mint=Keypair.fromSeed(new Uint8Array(32).fill(19));
const setup=async(bridgeClock:unknown)=>{
 const launch=await prepareLaunch({...input,wallet_public_key:wallet.publicKey.toBase58(),mint_address:mint.publicKey.toBase58()},rpc(),clock);
 const events:string[]=[];
 const bridge=createWalletBridge({public_key:launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async tx=>{events.push('wallet');tx.partialSign(wallet);return tx;}},rpc(),bridgeClock as Clock);
 const run=()=>bridge.executeReviewedLaunch({launch,approval:{intent_id:launch.intent_id,message_hash:launch.message_hash,user_approved:true},
  mint_signer:{public_key:launch.mint_address,partialSign:async tx=>{events.push('mint');tx.partialSign(mint);return tx;}},
  recordSigned:async()=>{events.push('record');},submitSigned:async s=>{events.push('submit');return s.signature;}});
 return {events,run};
};
describe('wallet bridge freshness reads its clock the way the frontend bridge does',()=>{
 it.each([
  ['null',null],
  ['an object without now',{}],
  ['a non-function now',{now:now}],
  ['a now returning epoch milliseconds',{now:()=>Date.parse(now)}],
  ['a now returning an ISO string',{now:()=>now}],
  ['a now returning an invalid Date',{now:()=>new Date(Number.NaN)}],
 ])('refuses %s with INVALID_QUOTE_CLOCK before any signer runs',async(_name,badClock)=>{
  const f=await setup(badClock);
  await expect(f.run()).rejects.toMatchObject({name:'LaunchError',code:'INVALID_QUOTE_CLOCK'});
  expect(f.events).toEqual([]);
 });
 it('still signs and submits with a valid clock',async()=>{
  const f=await setup(clock);
  const result=await f.run();
  expect(result.status).toBe('submitted');
  expect(f.events).toEqual(['mint','wallet','record','submit']);
 });
});
