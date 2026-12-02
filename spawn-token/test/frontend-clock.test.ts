import {describe,expect,it} from 'vitest';
import {Keypair} from '@solana/web3.js';
import {createFrontendWalletBridge,type BackendLaunchEnvelope,type FrontendWalletOptions} from '../src/frontend.js';
import {prepareLaunch} from '../src/launch.js';
import type {Clock} from '../src/types.js';
import {input,rpc,clock,now} from './fixtures.js';
// Explicitly public synthetic fixture vectors. No user wallet/mint/network involved.
const wallet=Keypair.fromSeed(new Uint8Array(32).fill(17)),mint=Keypair.fromSeed(new Uint8Array(32).fill(19));
const setup=async(bridgeClock:unknown)=>{
 const launch=await prepareLaunch({...input,wallet_public_key:wallet.publicKey.toBase58(),mint_address:mint.publicKey.toBase58()},rpc(),clock);
 const events:string[]=[];
 const envelope:BackendLaunchEnvelope={intent_id:launch.intent_id,agent_id:launch.agent_id,agent_version:launch.agent_version,state:'awaiting_wallet',expected_wallet_public_key:launch.wallet_public_key,network:launch.network,parameters_hash:launch.parameters_hash,prepared_launch:launch};
 const options:FrontendWalletOptions={wallet:{public_key:launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async tx=>{events.push('wallet');tx.partialSign(wallet);return tx;}},rpc:rpc(),clock:bridgeClock as Clock,
  resolveMintSigner:async()=>({public_key:launch.mint_address,partialSign:async tx=>{events.push('mint');tx.partialSign(mint);return tx;}}),
  confirmReview:async()=>{events.push('review');return true;},recordSigned:async()=>{events.push('record');},submitSigned:async submission=>{events.push('submit');return submission.signature;}};
 return {envelope,events,options};
};
describe('frontend reviewAndSubmit reads its clock the way verifyLaunchReceipt does',()=>{
 it.each([
  ['null',null],
  ['an object without now',{}],
  ['a non-function now',{now:now}],
  ['a now returning epoch milliseconds',{now:()=>Date.parse(now)}],
  ['a now returning an ISO string',{now:()=>now}],
  ['a now returning an invalid Date',{now:()=>new Date(Number.NaN)}],
 ])('refuses %s with INVALID_QUOTE_CLOCK before the review prompt',async(_name,badClock)=>{
  const f=await setup(badClock);
  await expect(createFrontendWalletBridge(f.options).reviewAndSubmit(f.envelope)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_QUOTE_CLOCK'});
  expect(f.events).toEqual([]);
 });
 it('still reviews, signs and submits with a valid clock',async()=>{
  const f=await setup(clock);
  const result=await createFrontendWalletBridge(f.options).reviewAndSubmit(f.envelope);
  expect(result.outcome).toBe('submitted');
  expect(f.events).toEqual(['review','mint','wallet','record','submit']);
 });
});
