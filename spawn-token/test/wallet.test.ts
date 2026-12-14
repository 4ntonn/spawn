import { describe,expect,it,vi } from 'vitest';
import { Keypair, Transaction } from '@solana/web3.js';
import { prepareLaunch } from '../src/launch.js';
import { LaunchError } from '../src/metadata.js';
import * as candidate from '../src/wallet.js';
import type { WalletAdapter, WalletBridge, Clock, LaunchRpc, ClientMintSigner, WalletSubmission } from '../src/types.js';
import { input,clock,rpc } from './fixtures.js';
// Deliberately public synthetic fixture keys. Never a user's wallet or real mint; fake network, no network calls.
const fixtureWallet=Keypair.fromSeed(new Uint8Array(32).fill(17));
const fixtureMint=Keypair.fromSeed(new Uint8Array(32).fill(19));
const setup=async(overrides:Partial<WalletAdapter>={})=>{
 const launch=await prepareLaunch({...input,wallet_public_key:fixtureWallet.publicKey.toBase58(),mint_address:fixtureMint.publicKey.toBase58()},rpc(),clock);
 const events:string[]=[];
 const wallet:WalletAdapter={public_key:launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async tx=>{events.push('wallet_signature');tx.partialSign(fixtureWallet);return tx;},...overrides};
 const mint_signer:ClientMintSigner={public_key:launch.mint_address,partialSign:async tx=>{events.push('mint_signature');tx.partialSign(fixtureMint);return tx;}};
 const bridge=(candidate as unknown as {createWalletBridge(wallet:WalletAdapter,rpc:LaunchRpc,clock?:Clock):WalletBridge}).createWalletBridge(wallet,rpc(),clock);
 const execution={launch,approval:{intent_id:launch.intent_id,message_hash:launch.message_hash,user_approved:true as const},mint_signer,
  recordSigned:async(s:WalletSubmission)=>{expect(s.signature.length).toBeGreaterThan(20);events.push('record');},submitSigned:async(s:WalletSubmission)=>{events.push('submit');return s.signature;}};
 return {launch,events,bridge,execution};
};
describe('browser human wallet boundary with synthetic fixture-only signatures',()=>{
 it('records approved exact bytes/signature before user-browser transport',async()=>{
  const {bridge,execution,events}=await setup();
  const result=await bridge.executeReviewedLaunch(execution);
  expect(result.status).toBe('submitted');expect(events).toEqual(['mint_signature','wallet_signature','record','submit']);
  const tx=Transaction.from(Buffer.from(result.submission.signed_transaction_base64,'base64'));
  expect(tx.verifySignatures()).toBe(true);expect(tx.serializeMessage().toString('base64')).toBe(execution.launch.unsigned_message_base64);
 });
 it('verifies and delivers a private wire snapshot of a same-realm wallet result',async()=>{
  let walletBytes: Buffer | undefined;
  let walletVerificationCalls=0;
  const f=await setup({signTransaction:async tx=>{
   tx.partialSign(fixtureWallet);
   const serialize=tx.serialize.bind(tx);
   tx.serialize=options=>{
    const bytes=serialize(options);
    walletBytes=Buffer.from(bytes);
    return bytes;
   };
   const verify=tx.verifySignatures.bind(tx);
   tx.verifySignatures=requireAll=>{
    walletVerificationCalls++;
    return verify(requireAll);
   };
   return tx;
  }});
  const recordSigned=vi.fn(f.execution.recordSigned);
  const submitSigned=vi.fn(f.execution.submitSigned);
  const result=await f.bridge.executeReviewedLaunch({...f.execution,recordSigned,submitSigned});
  expect(result.status).toBe('submitted');
  expect(walletVerificationCalls).toBe(0);
  expect(result.submission.signed_transaction_base64).toBe(walletBytes?.toString('base64'));
  expect(recordSigned).toHaveBeenCalledExactlyOnceWith(result.submission);
  expect(submitSigned).toHaveBeenCalledExactlyOnceWith(result.submission);
 });
 it('rejects absence of a human approval before invoking any signer',async()=>{
  const {bridge,execution,events}=await setup();
  await expect(bridge.executeReviewedLaunch({...execution,approval:{...execution.approval,user_approved:false as unknown as true}})).rejects.toThrow('APPROVAL'); expect(events).toEqual([]);
 });
 it('refuses a non-cloneable launch with a LaunchError and never signs',async()=>{
  const {bridge,execution,events}=await setup();
  const bad={...execution,launch:{...execution.launch,extra:()=>{}}};
  let caught:unknown;
  try{await bridge.executeReviewedLaunch(bad);}catch(error){caught=error;}
  expect(caught).toBeInstanceOf(LaunchError);
  expect((caught as LaunchError).code).toBe('INVALID_LAUNCH_STATE');
  expect(events).toEqual([]);
 });
 it('rejects unsupported wallet feature before mint signing',async()=>{
  const {bridge,execution,events}=await setup({signTransaction:undefined});await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('UNSUPPORTED_WALLET');expect(events).toEqual([]);
 });
 it('rejects wallet on wrong advertised network',async()=>{const {bridge,execution,events}=await setup({supported_networks:['mainnet-beta']});await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('NETWORK');expect(events).toEqual([]);});
 it('rejects wrong connected wallet',async()=>{const {bridge,execution}=await setup({public_key:input.wallet_public_key});await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('WALLET');});
 it('rejects mismatched mint signer',async()=>{const {bridge,execution}=await setup();await expect(bridge.executeReviewedLaunch({...execution,mint_signer:{...execution.mint_signer,public_key:input.mint_address}})).rejects.toThrow('MINT');});
 it('respects cancelled user gesture before signing',async()=>{const {bridge,execution,events}=await setup();const controller=new AbortController();controller.abort();await expect(bridge.executeReviewedLaunch({...execution,signal:controller.signal})).rejects.toThrow('CANCELLED');expect(events).toEqual([]);});
 it('does not submit after cancellation while wallet prompt is open',async()=>{
  const controller=new AbortController();const {bridge,execution,events}=await setup({signTransaction:async tx=>{tx.partialSign(fixtureWallet);controller.abort();return tx;}});
  await expect(bridge.executeReviewedLaunch({...execution,signal:controller.signal})).rejects.toThrow('CANCELLED');expect(events).not.toContain('submit');
 });
 it('rejects wallet modified message and never submits',async()=>{const {bridge,execution,events}=await setup({signTransaction:async tx=>{tx.recentBlockhash=input.wallet_public_key;return tx;}});await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('MESSAGE');expect(events).not.toContain('submit');});
 it('rejects cryptographically invalid wallet signatures',async()=>{const {bridge,execution,events}=await setup({signTransaction:async tx=>{tx.addSignature(fixtureWallet.publicKey,Buffer.alloc(64,1));return tx;}});await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('SIGNATURE');expect(events).not.toContain('submit');});
 it('preserves unknown signed outcome without spending again',async()=>{
  const {bridge,execution,events}=await setup();const result=await bridge.executeReviewedLaunch({...execution,submitSigned:async()=>{events.push('submit');throw new Error('transport timeout');}});
  expect(result.status).toBe('unknown');expect(result.submission.signature).toBeTruthy();
  await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('ALREADY_ATTEMPTED');expect(events.filter(e=>e==='wallet_signature')).toHaveLength(1);
 });
 it('returns unknown instead of throwing when freshness fails after recording',async()=>{
  const f=await setup();
  let feeCalls=0;
  // Freshness runs before mint signing, after it, after wallet signing and
  // once more after recordSigned; the fee moves only on that last check.
  const bridge=(candidate as any).createWalletBridge({public_key:f.launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async(tx:any)=>{f.events.push('wallet_signature');tx.partialSign(fixtureWallet);return tx;}},rpc({getFeeForMessage:async()=> (++feeCalls>=4?'20000':'10000')}),clock);
  const result=await bridge.executeReviewedLaunch(f.execution);
  expect(result.status).toBe('unknown');expect(result.submission.signature).toBeTruthy();
  expect(f.events).toContain('record');expect(f.events).not.toContain('submit');
  await expect(bridge.executeReviewedLaunch(f.execution)).rejects.toThrow('ALREADY_ATTEMPTED');
 });
 it('never submits when durable signature recording fails',async()=>{const {bridge,execution,events}=await setup();await expect(bridge.executeReviewedLaunch({...execution,recordSigned:async()=>{throw new Error('offline');}})).rejects.toThrow('offline');expect(events).not.toContain('submit');await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('ALREADY_ATTEMPTED');});
 it('rejects wallet refusal with no transport/retry',async()=>{const {bridge,execution,events}=await setup({signTransaction:async()=>{throw new Error('User rejected');}});await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('User rejected');expect(events).not.toContain('submit');await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('ALREADY_ATTEMPTED');});
 it('rejects stale quote without signing',async()=>{const {execution,events}=await setup();const bridge=(candidate as any).createWalletBridge({public_key:execution.launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async()=>{events.push('wallet_signature');}},rpc(),{now:()=>new Date('2026-10-03T21:22:00.000Z')});await expect(bridge.executeReviewedLaunch(execution)).rejects.toThrow('EXPIRED');expect(events).toEqual([]);});
});

describe('fresh wallet message costs',()=>{
 it('rejects changed exact fee before any signing',async()=>{
  const f=await setup();
  const wallet:WalletAdapter={public_key:f.launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async tx=>{f.events.push('wallet_signature');tx.partialSign(fixtureWallet);return tx;}};
  const bridge=(candidate as any).createWalletBridge(wallet,rpc({getFeeForMessage:async()=> '20000'}),clock);
  await expect(bridge.executeReviewedLaunch(f.execution)).rejects.toThrow('STALE_QUOTE');expect(f.events).toEqual([]);
 });
 it('fences concurrent clicks so the wallet is prompted once',async()=>{
  const f=await setup();const results=await Promise.allSettled([f.bridge.executeReviewedLaunch(f.execution),f.bridge.executeReviewedLaunch(f.execution)]);
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);expect(f.events.filter(e=>e==='wallet_signature')).toHaveLength(1);
 });
 it('isolates WalletSubmission from mutations in recordSigned and submitSigned',async()=>{
  const f=await setup();
  let originalSig='';
  let originalTx='';
  let submittedTx='';
  let submittedSig='';
  const result=await f.bridge.executeReviewedLaunch({
   ...f.execution,
   recordSigned:async s=>{
    originalSig=s.signature;
    originalTx=s.signed_transaction_base64;
    s.signed_transaction_base64='TAMPERED_BYTES';
    s.signature='tampered-record-sig';
    s.message_hash='0'.repeat(64);
    f.events.push('record');
   },
   submitSigned:async s=>{
    submittedTx=s.signed_transaction_base64;
    submittedSig=s.signature;
    // Mutating s.signature to match a spoofed return value must not bypass mismatch detection.
    s.signature='spoofed-return-sig';
    f.events.push('submit');
    return 'spoofed-return-sig';
   },
  });
  expect(submittedTx).toBe(originalTx);
  expect(submittedSig).toBe(originalSig);
  expect(result.status).toBe('unknown');
  expect(result.submission.signature).toBe(originalSig);
  expect(result.submission.signed_transaction_base64).toBe(originalTx);
  expect(result.submission.message_hash).toBe(f.launch.message_hash);
 });
 it.each([-Infinity,-1,1.5,NaN,Number.MAX_SAFE_INTEGER+1])('rejects invalid RPC block height %s with EXPIRED_TRANSACTION',async badHeight=>{
  const f=await setup();
  const wallet:WalletAdapter={public_key:f.launch.wallet_public_key,supported_networks:['devnet'],signTransaction:async tx=>{f.events.push('wallet_signature');tx.partialSign(fixtureWallet);return tx;}};
  const bridge=(candidate as unknown as {createWalletBridge(wallet:WalletAdapter,rpc:LaunchRpc,clock?:Clock):WalletBridge}).createWalletBridge(wallet,rpc({getBlockHeight:async()=>badHeight}),clock);
  await expect(bridge.executeReviewedLaunch(f.execution)).rejects.toMatchObject({name:'LaunchError',code:'EXPIRED_TRANSACTION'});
  expect(f.events).toEqual([]);
 });
 it('rejects non-object options, launch, or mint_signer with LaunchError instead of TypeError',async()=>{
  const f=await setup();
  for(const badOptions of [null,undefined,[]]){
   const err=await f.bridge.executeReviewedLaunch(badOptions as never).catch(e=>e);
   expect(err).toBeInstanceOf(LaunchError);
  }
  for(const badLaunch of [null,undefined,[]]){
   const err=await f.bridge.executeReviewedLaunch({...f.execution,launch:badLaunch as never}).catch(e=>e);
   expect(err).toBeInstanceOf(LaunchError);
  }
  const missingSignerErr=await f.bridge.executeReviewedLaunch({...f.execution,mint_signer:null as never}).catch(e=>e);
  expect(missingSignerErr).toBeInstanceOf(LaunchError);
  expect((missingSignerErr as LaunchError).code).toBe('CLIENT_MINT_SIGNER_MISMATCH');
  expect(f.events).toEqual([]);
 });
 it('validates signer, recordSigned, submitSigned callbacks and supported_networks before attempting launch',async()=>{
  const f=await setup({signTransaction:true as unknown as WalletAdapter['signTransaction']});
  await expect(f.bridge.executeReviewedLaunch(f.execution)).rejects.toMatchObject({name:'LaunchError',code:'UNSUPPORTED_WALLET_FEATURE'});
  expect(f.events).toEqual([]);

  const badNet=await setup({supported_networks:null as unknown as WalletAdapter['supported_networks']});
  await expect(badNet.bridge.executeReviewedLaunch(badNet.execution)).rejects.toMatchObject({name:'LaunchError',code:'UNSUPPORTED_WALLET_NETWORK'});
  expect(badNet.events).toEqual([]);

  const f2=await setup();
  await expect(f2.bridge.executeReviewedLaunch({...f2.execution,mint_signer:{public_key:f2.launch.mint_address,partialSign:null as never}})).rejects.toMatchObject({name:'LaunchError',code:'CLIENT_MINT_SIGNER_MISMATCH'});
  await expect(f2.bridge.executeReviewedLaunch({...f2.execution,recordSigned:null as never})).rejects.toMatchObject({name:'LaunchError',code:'INVALID_LAUNCH_CALLBACKS'});
  await expect(f2.bridge.executeReviewedLaunch({...f2.execution,submitSigned:null as never})).rejects.toMatchObject({name:'LaunchError',code:'INVALID_LAUNCH_CALLBACKS'});
  expect(f2.events).toEqual([]);
  // None of the pre-flight callback rejections should poison attempted for the valid launch.
  const ok=await f2.bridge.executeReviewedLaunch(f2.execution);
  expect(ok.status).toBe('submitted');
 });
 it('rejects wallet network change mid-signing before recording or submitting',async()=>{
  const networks:['devnet'|'mainnet-beta']=['devnet'];
  const f=await setup({
   supported_networks:networks,
   signTransaction:async tx=>{f.events.push('wallet_signature');tx.partialSign(fixtureWallet);networks[0]='mainnet-beta';return tx;},
  });
  await expect(f.bridge.executeReviewedLaunch(f.execution)).rejects.toMatchObject({name:'LaunchError',code:'UNSUPPORTED_WALLET_NETWORK'});
  expect(f.events).toEqual(['mint_signature','wallet_signature']);
 });
 it('rejects non-Transaction returns from partialSign and signTransaction with LaunchError',async()=>{
  const f1=await setup();
  await expect(f1.bridge.executeReviewedLaunch({
   ...f1.execution,
   mint_signer:{public_key:f1.launch.mint_address,partialSign:async()=>null as never},
  })).rejects.toMatchObject({name:'LaunchError',code:'INVALID_CLIENT_MINT_SIGNATURE'});
  expect(f1.events).toEqual([]);

  const f2=await setup({signTransaction:async()=>({} as never)});
  await expect(f2.bridge.executeReviewedLaunch(f2.execution)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_WALLET_SIGNATURE'});
  expect(f2.events).toEqual(['mint_signature']);

  // Foreign-copy Transaction (different @solana/web3.js instance, so instanceof Transaction is false) must succeed.
  const wrapForeign=(inner:Transaction):Transaction=>{
   const foreign={
    signatures:inner.signatures,
    get signature(){return inner.signature;},
    serializeMessage:()=>inner.serializeMessage(),
    verifySignatures:(requireAll?:boolean)=>inner.verifySignatures(requireAll),
    serialize:(cfg?:{requireAllSignatures?:boolean;verifySignatures?:boolean})=>inner.serialize(cfg),
   };
   expect(foreign instanceof Transaction).toBe(false);
   return foreign as unknown as Transaction;
  };
  const f3=await setup({
   signTransaction:async tx=>{
    f3.events.push('wallet_signature');
    tx.partialSign(fixtureWallet);
    return wrapForeign(tx);
   },
  });
  const ok=await f3.bridge.executeReviewedLaunch({
   ...f3.execution,
   mint_signer:{
    public_key:f3.launch.mint_address,
    partialSign:async tx=>{
     f3.events.push('mint_signature');
     tx.partialSign(fixtureMint);
     return wrapForeign(tx);
    },
   },
  });
  expect(ok.status).toBe('submitted');
  expect(f3.events).toEqual(['mint_signature','wallet_signature','record','submit']);
  const verified=Transaction.from(Buffer.from(ok.submission.signed_transaction_base64,'base64'));
  expect(verified.verifySignatures(true)).toBe(true);

  // Structural look-alike whose serialize() fails or returns invalid bytes must still fail with LaunchError.
  const f4=await setup({
   signTransaction:async tx=>({
    signatures:tx.signatures,
    serializeMessage:()=>tx.serializeMessage(),
    verifySignatures:()=>true,
    serialize:()=>{throw new Error('corrupt');},
   } as unknown as Transaction),
  });
  await expect(f4.bridge.executeReviewedLaunch(f4.execution)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_WALLET_SIGNATURE'});
 });
});
