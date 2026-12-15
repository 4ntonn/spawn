import { createWalletBridge } from './wallet.js';
import { validatePreparedLaunch } from './launch.js';
import { LaunchError, cloneStructured, isRecord, requireCondition } from './metadata.js';
import type { PreparedLaunch,WalletAdapter,LaunchRpc,Clock,ClientMintSigner,LaunchReview,WalletSubmission } from './types.js';
export interface BackendLaunchEnvelope {
  intent_id:string; agent_id:string; agent_version:number; state:string;
  expected_wallet_public_key:string; network:string; parameters_hash:string; prepared_launch?:unknown;
}
export interface FrontendWalletOptions {
  wallet:WalletAdapter; rpc:LaunchRpc; clock?:Clock;
  /** Resolve the existing ephemeral client signer for this exact predetermined mint. Never generate a replacement here. */
  resolveMintSigner:(launch:PreparedLaunch)=>Promise<ClientMintSigner>;
  /** Display this exact review and resolve true only from the human's explicit approval gesture. */
  confirmReview:(review:LaunchReview)=>Promise<boolean>;
  /** Persist only these public fields to authenticated backend. No signed bytes or signer secret transmitted. */
  recordSigned:(intent_id:string,submission:{transaction_signature:string;message_hash:string})=>Promise<void>;
  /** User browser transport of exactly the wallet-approved bytes, after durable signature recording. */
  submitSigned:(submission:WalletSubmission)=>Promise<string>;
}
export interface FrontendWalletBridge {
  availability():{available:boolean;reason?:string};
  reviewAndSubmit(intent:BackendLaunchEnvelope):Promise<{transaction_signature:string;outcome:'submitted'|'unknown'}>;
}
const UNAVAILABLE_REASON='A connected wallet with explicit transaction signing and supported network is required';
function readWalletSnapshot(wallet:unknown):{available:true;publicKey:string;supportedNetworks:readonly unknown[]}|{available:false;reason:string} {
  try {
    if (!isRecord(wallet)) return {available:false,reason:UNAVAILABLE_REASON};
    const adapter=wallet as unknown as WalletAdapter;
    const signTransaction=adapter.signTransaction;
    const publicKey=adapter.public_key;
    const supportedNetworks=adapter.supported_networks;
    if (typeof signTransaction==='function' && typeof publicKey==='string' && publicKey.trim().length>0 && Array.isArray(supportedNetworks) && supportedNetworks.length>0) {
      return {available:true,publicKey,supportedNetworks};
    }
  } catch {
    // Fail closed on revoked proxies or throwing wallet getters.
  }
  return {available:false,reason:UNAVAILABLE_REASON};
}
/** Narrow adapter matching SPAWN UI's injected WalletBridge; not an authentication or wallet-connection mechanism. */
export function createFrontendWalletBridge(options:FrontendWalletOptions):FrontendWalletBridge {
  requireCondition(isRecord(options),'INVALID_LAUNCH_CALLBACKS');
  const wallet=options.wallet;
  const rpc=options.rpc;
  const clock=options.clock;
  const bridge=createWalletBridge(wallet,rpc,clock);
  const attempts=new Set<string>();
  const availability=()=>{
    const snapshot=readWalletSnapshot(wallet);
    return snapshot.available?{available:true}:{available:false,reason:snapshot.reason};
  };
  return {
    availability,
    async reviewAndSubmit(intent){
      const walletSnapshot=readWalletSnapshot(wallet);
      requireCondition(walletSnapshot.available,'UNSUPPORTED_WALLET_FEATURE');
      requireCondition(isRecord(intent),'INVALID_LAUNCH_STATE');
      const envelope=cloneStructured(intent,'INVALID_LAUNCH_STATE');
      requireCondition(envelope.state==='prepared'||envelope.state==='awaiting_wallet','INVALID_LAUNCH_STATE');
      requireCondition(isRecord(envelope.prepared_launch),'FULL_PREPARED_LAUNCH_REQUIRED');
      const launch=envelope.prepared_launch as unknown as PreparedLaunch;
      requireCondition(typeof envelope.intent_id==='string' && envelope.intent_id.length>0 && envelope.intent_id===launch.intent_id && envelope.agent_id===launch.agent_id && envelope.agent_version===launch.agent_version && envelope.expected_wallet_public_key===launch.wallet_public_key && envelope.network===launch.network && envelope.parameters_hash===launch.parameters_hash,'LAUNCH_ENVELOPE_MISMATCH');
      requireCondition(walletSnapshot.publicKey===launch.wallet_public_key,'CONNECTED_WALLET_MISMATCH');
      requireCondition(walletSnapshot.supportedNetworks.includes(launch.network),'UNSUPPORTED_WALLET_NETWORK');
      const confirmReview=options.confirmReview,resolveMintSigner=options.resolveMintSigner,recordSigned=options.recordSigned,submitSigned=options.submitSigned;
      requireCondition(typeof confirmReview==='function' && typeof resolveMintSigner==='function' && typeof recordSigned==='function' && typeof submitSigned==='function','INVALID_LAUNCH_CALLBACKS');
      requireCondition(!attempts.has(envelope.intent_id),'LAUNCH_ALREADY_ATTEMPTED');
      attempts.add(envelope.intent_id);
      try {
        await validatePreparedLaunch(launch);
        // Snapshot the clock and reading once, rejecting array-backed clocks/readings and timestamps
        // outside the ECMAScript Date range (+/-8.64e15 ms), matching createWalletBridge and verifyLaunchReceipt.
        let now:number;
        if (clock===undefined) {
          now=Date.now();
        } else {
          try {
            requireCondition(isRecord(clock),'INVALID_QUOTE_CLOCK');
            const nowFn=clock.now;
            requireCondition(typeof nowFn==='function','INVALID_QUOTE_CLOCK');
            const reading:unknown=nowFn.call(clock);
            requireCondition(isRecord(reading),'INVALID_QUOTE_CLOCK');
            const getTimeFn=reading.getTime;
            requireCondition(typeof getTimeFn==='function','INVALID_QUOTE_CLOCK');
            const ms:unknown=getTimeFn.call(reading);
            requireCondition(typeof ms==='number'&&Number.isFinite(ms)&&Math.abs(ms)<=8.64e15,'INVALID_QUOTE_CLOCK');
            now=ms;
          } catch (error) {
            if (error instanceof LaunchError) throw error;
            throw new LaunchError('INVALID_QUOTE_CLOCK');
          }
        }
        requireCondition(now>=Date.parse(launch.quote.quoted_at)&&now<Date.parse(launch.expires_at),'EXPIRED_OR_STALE_QUOTE');
      } catch (error) {
        // Nothing was shown or signed yet, so a refused check must not use up the intent:
        // a browser clock a little behind quoted_at is inside the window seconds later.
        attempts.delete(envelope.intent_id);
        throw error;
      }
      let approved:boolean;
      try {
        approved=await confirmReview.call(options,structuredClone(launch.review));
      } catch (error) {
        // A rejected review callback is an infrastructure failure before any
        // signing, like signer resolution below: nothing was approved, signed
        // or submitted, so it must not use up the intent. Resolving false is
        // the decline verdict and still fences the intent, as before.
        attempts.delete(envelope.intent_id);
        throw error;
      }
      requireCondition(approved===true,'EXPLICIT_USER_APPROVAL_REQUIRED');
      let mint_signer:ClientMintSigner;
      try {
        mint_signer=await resolveMintSigner.call(options,structuredClone(launch));
        // A resolved signer for the wrong key (or without partialSign) is
        // refused by the wallet bridge before its fence, signing nothing,
        // so it is the same pre-signing infrastructure failure as a
        // resolution that throws: check the shape here, inside the
        // release-on-throw block, instead of spending the intent on it.
        requireCondition(isRecord(mint_signer) && mint_signer.public_key===launch.mint_address && typeof mint_signer.partialSign==='function','CLIENT_MINT_SIGNER_MISMATCH');
      } catch (error) {
        // Signer resolution is infrastructure before any signing: a
        // transient failure (for example the ephemeral signer store being
        // unavailable) signed and submitted nothing, so it must not use up
        // the intent. A declined review above still does, and the retry
        // shows the review again for a fresh explicit approval.
        attempts.delete(envelope.intent_id);
        throw error;
      }
      const result=await bridge.executeReviewedLaunch({launch,approval:{intent_id:launch.intent_id,message_hash:launch.message_hash,user_approved:true},mint_signer,
        recordSigned:submission=>recordSigned.call(options,launch.intent_id,{transaction_signature:submission.signature,message_hash:submission.message_hash}),submitSigned:submission=>submitSigned.call(options,submission)});
      return {transaction_signature:result.submission.signature,outcome:result.status};
    }
  };
}
