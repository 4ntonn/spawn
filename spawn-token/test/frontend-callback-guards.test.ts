import {describe,expect,it} from 'vitest';
import {Keypair} from '@solana/web3.js';
import {createFrontendWalletBridge,type BackendLaunchEnvelope,type FrontendWalletOptions} from '../src/frontend.js';
import {prepareLaunch} from '../src/launch.js';
import {LaunchError} from '../src/metadata.js';
import {input,rpc,clock} from './fixtures.js';

const wallet=Keypair.fromSeed(new Uint8Array(32).fill(31));
const mint=Keypair.fromSeed(new Uint8Array(32).fill(37));

async function setup(){
 const launch=await prepareLaunch(
  {...input,wallet_public_key:wallet.publicKey.toBase58(),mint_address:mint.publicKey.toBase58()},
  rpc(),
  clock,
 );
 const events:string[]=[];
 const envelope:BackendLaunchEnvelope={
  intent_id:launch.intent_id,
  agent_id:launch.agent_id,
  agent_version:launch.agent_version,
  state:'awaiting_wallet',
  expected_wallet_public_key:launch.wallet_public_key,
  network:launch.network,
  parameters_hash:launch.parameters_hash,
  prepared_launch:launch,
 };
 const options:FrontendWalletOptions={
  wallet:{
   public_key:launch.wallet_public_key,
   supported_networks:['devnet'],
   signTransaction:async tx=>{events.push('wallet');tx.partialSign(wallet);return tx;},
  },
  rpc:rpc(),
  clock,
  resolveMintSigner:async()=>({
   public_key:launch.mint_address,
   partialSign:async tx=>{events.push('mint');tx.partialSign(mint);return tx;},
  }),
  confirmReview:async()=>{events.push('review');return true;},
  recordSigned:async()=>{events.push('record');},
  submitSigned:async submission=>{events.push('submit');return submission.signature;},
 };
 return {launch,envelope,events,options};
}

describe('frontend wallet bridge callback guards',()=>{
 it.each(['confirmReview','resolveMintSigner','recordSigned','submitSigned'] as const)(
  'fails closed with INVALID_LAUNCH_CALLBACKS before review, signing, or attempt consumption when %s is missing',
  async callbackName=>{
   const f=await setup();
   const original=f.options[callbackName];
   (f.options as unknown as Record<string,unknown>)[callbackName]=undefined;
   const bridge=createFrontendWalletBridge(f.options);

   const err=await bridge.reviewAndSubmit(f.envelope).catch(e=>e);
   expect(err).toBeInstanceOf(LaunchError);
   expect((err as LaunchError).code).toBe('INVALID_LAUNCH_CALLBACKS');
   expect(f.events).toEqual([]);

   // Restoring the missing callback must still permit submitting the same intent (attempts not poisoned).
   (f.options as unknown as Record<string,unknown>)[callbackName]=original;
   const result=await bridge.reviewAndSubmit(f.envelope);
   expect(result.outcome).toBe('submitted');
   expect(f.events).toEqual(['review','mint','wallet','record','submit']);
  },
 );

 it('snapshots recordSigned before review so mutating options mid-flight cannot crash after wallet signing',async()=>{
  const f=await setup();
  f.options.confirmReview=async()=>{
   f.events.push('review');
   (f.options as unknown as Record<string,unknown>).recordSigned=null;
   return true;
  };
  const bridge=createFrontendWalletBridge(f.options);
  const result=await bridge.reviewAndSubmit(f.envelope);
  expect(result.outcome).toBe('submitted');
  expect(f.events).toEqual(['review','mint','wallet','record','submit']);
 });

 it.each([null,undefined,'bad',[]])('rejects non-object options %j with LaunchError instead of TypeError',badOptions=>{
  expect(()=>createFrontendWalletBridge(badOptions as unknown as FrontendWalletOptions)).toThrow(LaunchError);
  try{
   createFrontendWalletBridge(badOptions as unknown as FrontendWalletOptions);
  }catch(err){
   expect(err).toBeInstanceOf(LaunchError);
   expect((err as LaunchError).code).toBe('INVALID_LAUNCH_CALLBACKS');
  }
 });
});
