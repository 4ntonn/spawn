import {describe,expect,it} from 'vitest';
import {Keypair} from '@solana/web3.js';
import {createFrontendWalletBridge,type BackendLaunchEnvelope,type FrontendWalletOptions} from '../src/frontend.js';
import {prepareLaunch} from '../src/launch.js';
import {input,rpc,clock,now} from './fixtures.js';
// Explicitly public synthetic fixture vectors. No user wallet/mint/network involved.
const wallet=Keypair.fromSeed(new Uint8Array(32).fill(17)),mint=Keypair.fromSeed(new Uint8Array(32).fill(19));
const setup=async()=>{
 const launch=await prepareLaunch({...input,wallet_public_key:wallet.publicKey.toBase58(),mint_address:mint.publicKey.toBase58()},rpc(),clock);
 const events:string[]=[];
 // One clock object for the whole page: the browser clock starts 2 s behind the backend's quoted_at.
 let browserMs=Date.parse(now)-2_000;
 const browserClock={now:()=>new Date(browserMs)};
 const envelope:BackendLaunchEnvelope={intent_id:launch.intent_id,agent_id:launch.agent_id,agent_version:launch.agent_version,state:'awaiting_wallet',expected_wallet_public_key:launch.wallet_public_key,network:launch.network,parameters_hash:launch.parameters_hash,prepared_launch:launch};
 const options:FrontendWalletOptions={wallet:{public_key:launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async tx=>{events.push('wallet');tx.partialSign(wallet);return tx;}},rpc:rpc(),clock:browserClock,
  resolveMintSigner:async()=>({public_key:launch.mint_address,partialSign:async tx=>{events.push('mint');tx.partialSign(mint);return tx;}}),
  confirmReview:async()=>{events.push('review');return true;},recordSigned:async()=>{events.push('record');},submitSigned:async submission=>{events.push('submit');return submission.signature;}};
 return {envelope,events,options,advance:(ms:number)=>{browserMs+=ms;}};
};
describe('frontend reviewAndSubmit keeps the intent when a check fails before the review prompt',()=>{
 it('submits the same envelope once the browser clock reaches quoted_at',async()=>{
  const f=await setup();
  const bridge=createFrontendWalletBridge(f.options);
  await expect(bridge.reviewAndSubmit(f.envelope)).rejects.toMatchObject({name:'LaunchError',code:'EXPIRED_OR_STALE_QUOTE'});
  expect(f.events).toEqual([]);
  // Three seconds later the same quote is inside its window: the launch must still be possible.
  f.advance(3_000);
  const result=await bridge.reviewAndSubmit(f.envelope);
  expect(result.outcome).toBe('submitted');
  expect(f.events).toEqual(['review','mint','wallet','record','submit']);
 });
 it('still prompts the review once for two clicks in the same tick',async()=>{
  const f=await setup();
  f.advance(3_000);
  const bridge=createFrontendWalletBridge(f.options);
  const results=await Promise.allSettled([bridge.reviewAndSubmit(f.envelope),bridge.reviewAndSubmit(f.envelope)]);
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'LAUNCH_ALREADY_ATTEMPTED'}});
  expect(f.events.filter(e=>e==='review')).toHaveLength(1);
 });
 it('still refuses a second launch after a declined review',async()=>{
  const f=await setup();
  f.advance(3_000);
  f.options.confirmReview=async()=>{f.events.push('review');return false;};
  const bridge=createFrontendWalletBridge(f.options);
  await expect(bridge.reviewAndSubmit(f.envelope)).rejects.toMatchObject({code:'EXPLICIT_USER_APPROVAL_REQUIRED'});
  await expect(bridge.reviewAndSubmit(f.envelope)).rejects.toMatchObject({code:'LAUNCH_ALREADY_ATTEMPTED'});
  expect(f.events).toEqual(['review']);
 });
 it('still submits after the review callback rejects once',async()=>{
  const f=await setup();
  f.advance(3_000);
  let reviews=0;
  f.options.confirmReview=async()=>{
   f.events.push('review');
   reviews+=1;
   if(reviews===1)throw new Error('review dialog unavailable');
   return true;
  };
  const bridge=createFrontendWalletBridge(f.options);
  await expect(bridge.reviewAndSubmit(f.envelope)).rejects.toThrow('review dialog unavailable');
  // A rejected callback is not a decline: nothing was signed or submitted,
  // so the same intent must remain usable inside its quote window.
  const result=await bridge.reviewAndSubmit(f.envelope);
  expect(result.outcome).toBe('submitted');
  expect(f.events).toEqual(['review','review','mint','wallet','record','submit']);
 });
 it('still submits after mint signer resolution fails once',async()=>{
  const f=await setup();
  f.advance(3_000);
  let resolutions=0;
  const resolve=f.options.resolveMintSigner;
  f.options.resolveMintSigner=async launch=>{
   resolutions+=1;
   if(resolutions===1)throw new Error('signer store unavailable');
   return resolve(launch);
  };
  const bridge=createFrontendWalletBridge(f.options);
  await expect(bridge.reviewAndSubmit(f.envelope)).rejects.toThrow('signer store unavailable');
  // Nothing was signed or submitted, so the same intent must remain usable
  // inside its quote window; the review is shown again for a fresh approval.
  const result=await bridge.reviewAndSubmit(f.envelope);
  expect(result.outcome).toBe('submitted');
  expect(f.events).toEqual(['review','review','mint','wallet','record','submit']);
 });
 it('still submits after resolution returns the wrong mint signer once',async()=>{
  const f=await setup();
  f.advance(3_000);
  let resolutions=0;
  const resolve=f.options.resolveMintSigner;
  f.options.resolveMintSigner=async launch=>{
   resolutions+=1;
   // The signer store hands back a signer for the wrong key: the wallet
   // bridge refuses it before its fence, signing and submitting nothing.
   if(resolutions===1)return {public_key:launch.wallet_public_key,partialSign:async tx=>tx};
   return resolve(launch);
  };
  const bridge=createFrontendWalletBridge(f.options);
  await expect(bridge.reviewAndSubmit(f.envelope)).rejects.toMatchObject({name:'LaunchError',code:'CLIENT_MINT_SIGNER_MISMATCH'});
  expect(f.events).toEqual(['review']);
  // Like a resolution that throws, a resolved-but-wrong signer is
  // infrastructure before any signing, so the intent stays usable and
  // the retry shows the review again for a fresh explicit approval.
  const result=await bridge.reviewAndSubmit(f.envelope);
  expect(result.outcome).toBe('submitted');
  expect(f.events).toEqual(['review','review','mint','wallet','record','submit']);
 });
});
