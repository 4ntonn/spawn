import { Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { validatePreparedLaunch,lamports } from './launch.js';
import { LaunchError, cloneStructured, requireCondition, sha256 } from './metadata.js';
import type { WalletAdapter, WalletBridge, LaunchRpc, Clock, PreparedLaunch, WalletSubmission } from './types.js';
function normalizeTransaction(value:unknown,code:string):Transaction {
  requireCondition(
    value !== null && typeof value === 'object'
    && typeof (value as Transaction).serializeMessage === 'function'
    && typeof (value as Transaction).verifySignatures === 'function'
    && typeof (value as Transaction).serialize === 'function'
    && Array.isArray((value as Transaction).signatures),
    code
  );
  if (value instanceof Transaction) return value;
  try {
    return Transaction.from((value as Transaction).serialize({requireAllSignatures:false,verifySignatures:false}));
  } catch {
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
    requireCondition(clock !== null && typeof clock === 'object' && !Array.isArray(clock), 'INVALID_QUOTE_CLOCK');
    const nowFn = clock.now;
    requireCondition(typeof nowFn === 'function', 'INVALID_QUOTE_CLOCK');
    const reading: unknown = nowFn.call(clock);
    requireCondition(reading !== null && typeof reading === 'object' && !Array.isArray(reading), 'INVALID_QUOTE_CLOCK');
    const getTimeFn = (reading as Date).getTime;
    requireCondition(typeof getTimeFn === 'function', 'INVALID_QUOTE_CLOCK');
    const now: unknown = getTimeFn.call(reading);
    requireCondition(typeof now === 'number' && Number.isFinite(now) && Math.abs(now) <= 8.64e15, 'INVALID_QUOTE_CLOCK');
    requireCondition(now >= Date.parse(launch.quote.quoted_at) && now<Date.parse(launch.expires_at),'EXPIRED_OR_STALE_QUOTE');
    requireCondition(wallet !== null && typeof wallet === 'object' && !Array.isArray(wallet) && wallet.public_key === launch.wallet_public_key,'CONNECTED_WALLET_CHANGED');
    const supportedNetworks = wallet.supported_networks;
    requireCondition(Array.isArray(supportedNetworks) && supportedNetworks.includes(launch.network),'UNSUPPORTED_WALLET_NETWORK');
    requireCondition(await rpc.getGenesisHash() === launch.expected_genesis_hash,'NETWORK_GENESIS_MISMATCH');
    const blockHeight=await rpc.getBlockHeight();
    requireCondition(Number.isSafeInteger(blockHeight) && blockHeight>=0 && blockHeight <= launch.last_valid_block_height,'EXPIRED_TRANSACTION');
    requireCondition(await rpc.getFeeForMessage(launch.unsigned_message_base64) === launch.quote.network_fee_lamports,'STALE_QUOTE_NETWORK_FEE');
    const simulation=await rpc.simulateAndQuote(Transaction.from(Buffer.from(launch.unsigned_transaction_base64,'base64')));
    requireCondition(simulation !== null && typeof simulation === 'object' && !Array.isArray(simulation) && simulation.err === null && simulation.account_rent_lamports === launch.quote.account_rent_lamports && simulation.rent_source === 'simulation_account_allocations','STALE_QUOTE_RENT_OR_SIMULATION');
    requireCondition(lamports(simulation.wallet_balance_lamports)>=lamports(launch.quote.estimated_total_lamports),'INSUFFICIENT_WALLET_BALANCE');
    abort(signal);
  }
  async function checkMessage(tx:Transaction,launch:PreparedLaunch):Promise<void> {
    requireCondition(tx.serializeMessage().toString('base64') === launch.unsigned_message_base64 && await sha256(tx.serializeMessage()) === launch.message_hash,'WALLET_MESSAGE_CHANGED');
  }
  return {
    get public_key(){return wallet.public_key;}, get supported_networks(){return wallet.supported_networks;},
    async executeReviewedLaunch(options){
      requireCondition(options !== null && typeof options === 'object' && !Array.isArray(options),'EXPLICIT_USER_APPROVAL_REQUIRED');
      requireCondition(options.launch !== null && typeof options.launch === 'object' && !Array.isArray(options.launch),'EXPLICIT_USER_APPROVAL_REQUIRED');
      // Snapshot immutable input before any awaited calls so UI mutation cannot alter the approved intent.
      const launch=cloneStructured(options.launch,'INVALID_LAUNCH_STATE');
      const approval=options.approval;
      requireCondition(approval !== null && typeof approval === 'object' && !Array.isArray(approval) && approval.user_approved === true && typeof launch.intent_id === 'string' && launch.intent_id.length > 0 && approval.intent_id === launch.intent_id && typeof launch.message_hash === 'string' && launch.message_hash.length > 0 && approval.message_hash === launch.message_hash,'EXPLICIT_USER_APPROVAL_REQUIRED');
      requireCondition(wallet !== null && typeof wallet === 'object' && !Array.isArray(wallet),'UNSUPPORTED_WALLET_FEATURE');
      const signTransaction=wallet.signTransaction;
      requireCondition(typeof signTransaction === 'function','UNSUPPORTED_WALLET_FEATURE');
      requireCondition(wallet.public_key === launch.wallet_public_key,'CONNECTED_WALLET_MISMATCH');
      const supportedNetworks=wallet.supported_networks;
      requireCondition(Array.isArray(supportedNetworks) && supportedNetworks.includes(launch.network),'UNSUPPORTED_WALLET_NETWORK');
      const mintSigner=options.mint_signer;
      requireCondition(mintSigner !== null && typeof mintSigner === 'object' && !Array.isArray(mintSigner) && mintSigner.public_key === launch.mint_address,'CLIENT_MINT_SIGNER_MISMATCH');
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
      requireCondition(tx.signatures.find(s=>s!==null&&typeof s==='object'&&s.publicKey&&typeof s.publicKey.toBase58==='function'&&s.publicKey.toBase58()===launch.mint_address)?.signature && tx.verifySignatures(false),'INVALID_CLIENT_MINT_SIGNATURE');
      await freshness(launch,signal);
      tx=normalizeTransaction(await signTransaction.call(wallet,tx),'INVALID_WALLET_SIGNATURE');
      await checkMessage(tx,launch); await freshness(launch,signal);
      requireCondition(tx.verifySignatures(true) && tx.signature !== null,'INVALID_WALLET_SIGNATURE');
      const submission:WalletSubmission={signature:bs58.encode(tx.signature),signed_transaction_base64:tx.serialize().toString('base64'),message_hash:launch.message_hash};
      // Must succeed before transport. Server persists signature/message hash; signed bytes remain browser-only.
      await recordSigned.call(options,{...submission});
      await freshness(launch,signal);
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
