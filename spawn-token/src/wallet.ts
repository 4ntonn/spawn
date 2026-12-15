import { Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { validatePreparedLaunch,lamports } from './launch.js';
import { LaunchError, cloneStructured, isRecord, requireCondition, sha256 } from './metadata.js';
import type { WalletAdapter, WalletBridge, LaunchRpc, Clock, PreparedLaunch, WalletSubmission } from './types.js';
const typedArrayProto=Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
const typedArrayTag=Object.getOwnPropertyDescriptor(typedArrayProto,Symbol.toStringTag)!.get!;
const typedArrayLength=Object.getOwnPropertyDescriptor(typedArrayProto,'length')!.get!;
const typedArraySet=typedArrayProto.set;
function normalizeTransaction(value:unknown,code:string):Transaction {
  try {
    requireCondition(isRecord(value),code);
    const candidate=value as unknown as Transaction;
    const serializeMessageFn=candidate.serializeMessage;
    const verifySignaturesFn=candidate.verifySignatures;
    const serializeFn=candidate.serialize;
    const signatures=candidate.signatures;
    requireCondition(
      typeof serializeMessageFn === 'function'
      && typeof verifySignaturesFn === 'function'
      && typeof serializeFn === 'function'
      && Array.isArray(signatures),
      code
    );
    // Both signers retain their own transaction. Verify a private copy of its wire data.
    const serialized:unknown=serializeFn.call(candidate,{requireAllSignatures:false,verifySignatures:false});
    requireCondition(typedArrayTag.call(serialized)==='Uint8Array',code);
    const byteLength=typedArrayLength.call(serialized) as number;
    const bytes=Buffer.allocUnsafe(byteLength);
    typedArraySet.call(bytes,serialized as Uint8Array);
    return Transaction.from(bytes);
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    throw new LaunchError(code);
  }
}
/** Browser-only bridge. Inject user-owned signers and transport; never give this object to an agent/tool runtime. */
export function createWalletBridge(wallet:WalletAdapter,rpc:LaunchRpc,clock:Clock={now:()=>new Date()}):WalletBridge {
  const attempted = new Set<string>();
  const abort = (signal?:AbortSignal)=>requireCondition(!signal?.aborted,'USER_CANCELLED');
  async function freshness(launch:PreparedLaunch,signal?:AbortSignal):Promise<void> {
    abort(signal);
    // A malformed injected clock is a LaunchError, as in the frontend bridge; never a TypeError or a stale-quote verdict.
    let now: number;
    try {
      requireCondition(isRecord(clock), 'INVALID_QUOTE_CLOCK');
      const nowFn = clock.now;
      requireCondition(typeof nowFn === 'function', 'INVALID_QUOTE_CLOCK');
      const reading: unknown = nowFn.call(clock);
      requireCondition(isRecord(reading), 'INVALID_QUOTE_CLOCK');
      const getTimeFn = reading.getTime;
      requireCondition(typeof getTimeFn === 'function', 'INVALID_QUOTE_CLOCK');
      const ms: unknown = getTimeFn.call(reading);
      requireCondition(typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15, 'INVALID_QUOTE_CLOCK');
      now = ms;
    } catch (error) {
      if (error instanceof LaunchError) throw error;
      throw new LaunchError('INVALID_QUOTE_CLOCK');
    }
    requireCondition(now >= Date.parse(launch.quote.quoted_at) && now<Date.parse(launch.expires_at),'EXPIRED_OR_STALE_QUOTE');
    requireCondition(isRecord(wallet) && wallet.public_key === launch.wallet_public_key,'CONNECTED_WALLET_CHANGED');
    const supportedNetworks = wallet.supported_networks;
    requireCondition(Array.isArray(supportedNetworks) && supportedNetworks.includes(launch.network),'UNSUPPORTED_WALLET_NETWORK');
    requireCondition(await rpc.getGenesisHash() === launch.expected_genesis_hash,'NETWORK_GENESIS_MISMATCH');
    const blockHeight=await rpc.getBlockHeight();
    requireCondition(Number.isSafeInteger(blockHeight) && blockHeight>=0 && blockHeight <= launch.last_valid_block_height,'EXPIRED_TRANSACTION');
    requireCondition(await rpc.getFeeForMessage(launch.unsigned_message_base64) === launch.quote.network_fee_lamports,'STALE_QUOTE_NETWORK_FEE');
    const simulation=await rpc.simulateAndQuote(Transaction.from(Buffer.from(launch.unsigned_transaction_base64,'base64')));
    requireCondition(isRecord(simulation) && simulation.err === null && simulation.account_rent_lamports === launch.quote.account_rent_lamports && simulation.rent_source === 'simulation_account_allocations','STALE_QUOTE_RENT_OR_SIMULATION');
    requireCondition(lamports(simulation.wallet_balance_lamports)>=lamports(launch.quote.estimated_total_lamports),'INSUFFICIENT_WALLET_BALANCE');
    abort(signal);
  }
  async function checkMessage(tx:Transaction,launch:PreparedLaunch):Promise<void> {
    const message=tx.serializeMessage();
    requireCondition(message.toString('base64') === launch.unsigned_message_base64 && await sha256(message) === launch.message_hash,'WALLET_MESSAGE_CHANGED');
  }
  return {
    get public_key(){return wallet.public_key;}, get supported_networks(){return wallet.supported_networks;},
    async executeReviewedLaunch(options){
      requireCondition(isRecord(options),'EXPLICIT_USER_APPROVAL_REQUIRED');
      const rawLaunch=options.launch;
      requireCondition(isRecord(rawLaunch),'EXPLICIT_USER_APPROVAL_REQUIRED');
      // Snapshot immutable input before any awaited calls so UI mutation cannot alter the approved intent.
      const launch=cloneStructured(rawLaunch,'INVALID_LAUNCH_STATE');
      const approval=options.approval;
      requireCondition(isRecord(approval) && approval.user_approved === true && typeof launch.intent_id === 'string' && launch.intent_id.length > 0 && approval.intent_id === launch.intent_id && typeof launch.message_hash === 'string' && launch.message_hash.length > 0 && approval.message_hash === launch.message_hash,'EXPLICIT_USER_APPROVAL_REQUIRED');
      requireCondition(isRecord(wallet),'UNSUPPORTED_WALLET_FEATURE');
      const signTransaction=wallet.signTransaction;
      requireCondition(typeof signTransaction === 'function','UNSUPPORTED_WALLET_FEATURE');
      requireCondition(wallet.public_key === launch.wallet_public_key,'CONNECTED_WALLET_MISMATCH');
      const supportedNetworks=wallet.supported_networks;
      requireCondition(Array.isArray(supportedNetworks) && supportedNetworks.includes(launch.network),'UNSUPPORTED_WALLET_NETWORK');
      const mintSigner=options.mint_signer;
      requireCondition(isRecord(mintSigner) && mintSigner.public_key === launch.mint_address,'CLIENT_MINT_SIGNER_MISMATCH');
      const partialSign=mintSigner.partialSign;
      requireCondition(typeof partialSign === 'function','CLIENT_MINT_SIGNER_MISMATCH');
      const recordSigned=options.recordSigned;
      const submitSigned=options.submitSigned;
      requireCondition(typeof recordSigned === 'function' && typeof submitSigned === 'function','INVALID_LAUNCH_CALLBACKS');
      const signal=options.signal;
      abort(signal);
      requireCondition(!attempted.has(launch.intent_id),'LAUNCH_ALREADY_ATTEMPTED');
      // Synchronous fence blocks repeated clicks, concurrent calls, refusal retries and unknown-outcome spending.
      attempted.add(launch.intent_id);
      await validatePreparedLaunch(launch); await freshness(launch,signal);
      let tx=Transaction.from(Buffer.from(launch.unsigned_transaction_base64,'base64'));
      tx=normalizeTransaction(await partialSign.call(mintSigner,tx),'INVALID_CLIENT_MINT_SIGNATURE');
      await checkMessage(tx,launch);
      requireCondition(tx.signatures.find(s=>{
        if (!isRecord(s)) return false;
        const pk=(s as {publicKey?:{toBase58?:()=>string}}).publicKey;
        return Boolean(pk && typeof pk.toBase58==='function' && pk.toBase58()===launch.mint_address);
      })?.signature && tx.verifySignatures(false),'INVALID_CLIENT_MINT_SIGNATURE');
      await freshness(launch,signal);
      tx=normalizeTransaction(await signTransaction.call(wallet,tx),'INVALID_WALLET_SIGNATURE');
      await checkMessage(tx,launch); await freshness(launch,signal);
      const signature=tx.signature;
      requireCondition(tx.verifySignatures(true) && signature !== null,'INVALID_WALLET_SIGNATURE');
      const submission:WalletSubmission={signature:bs58.encode(signature),signed_transaction_base64:tx.serialize().toString('base64'),message_hash:launch.message_hash};
      // Must succeed before transport. Server persists signature/message hash; signed bytes remain browser-only.
      await recordSigned.call(options,{...submission});
      try {
        await freshness(launch,signal);
      } catch {
        // The signature is already recorded and the intent fenced, so a
        // freshness failure here (fee/rent moved, block height passed,
        // quote expired, abort) is an unknown outcome to reconcile by
        // signature, exactly like a transport failure below — throwing
        // would strand the recorded signature with no submission returned
        // and no retry possible.
        return {status:'unknown',submission:{...submission}};
      }
      try {
        const returned=await submitSigned.call(options,{...submission});
        if(returned !== submission.signature) return {status:'unknown',submission:{...submission}};
        return {status:'submitted',submission:{...submission}};
      } catch {
        // Transport failure cannot establish financial failure. Read-only reconciliation must use this signature/mint.
        return {status:'unknown',submission:{...submission}};
      }
    }
  };
}
