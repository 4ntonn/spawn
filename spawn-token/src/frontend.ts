import { createWalletBridge } from './wallet.js';
import { validatePreparedLaunch } from './launch.js';
import { cloneStructured, requireCondition } from './metadata.js';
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
/** Narrow adapter matching SPAWN UI's injected WalletBridge; not an authentication or wallet-connection mechanism. */
export function createFrontendWalletBridge(options:FrontendWalletOptions):FrontendWalletBridge {
  requireCondition(options!==null && typeof options==='object' && !Array.isArray(options),'INVALID_LAUNCH_CALLBACKS');
  const clock=options.clock;
  const bridge=createWalletBridge(options.wallet,options.rpc,clock);
  const attempts=new Set<string>();
  const availability=()=>typeof options.wallet?.signTransaction==='function' && typeof options.wallet.public_key==='string' && options.wallet.public_key.trim().length>0 && Array.isArray(options.wallet.supported_networks) && options.wallet.supported_networks.length>0
    ?{available:true}:{available:false,reason:'A connected wallet with explicit transaction signing and supported network is required'};
  return {
    availability,
    async reviewAndSubmit(intent){
      requireCondition(availability().available,'UNSUPPORTED_WALLET_FEATURE');
      requireCondition(intent!==null && typeof intent==='object' && !Array.isArray(intent),'INVALID_LAUNCH_STATE');
      const envelope=cloneStructured(intent,'INVALID_LAUNCH_STATE');
      requireCondition(envelope.state==='prepared'||envelope.state==='awaiting_wallet','INVALID_LAUNCH_STATE');
      requireCondition(envelope.prepared_launch!==null && typeof envelope.prepared_launch==='object' && !Array.isArray(envelope.prepared_launch),'FULL_PREPARED_LAUNCH_REQUIRED');
      const launch=envelope.prepared_launch as PreparedLaunch;
      requireCondition(typeof envelope.intent_id==='string' && envelope.intent_id.length>0 && envelope.intent_id===launch.intent_id && envelope.agent_id===launch.agent_id && envelope.agent_version===launch.agent_version && envelope.expected_wallet_public_key===launch.wallet_public_key && envelope.network===launch.network && envelope.parameters_hash===launch.parameters_hash,'LAUNCH_ENVELOPE_MISMATCH');
      requireCondition(options.wallet.public_key===launch.wallet_public_key,'CONNECTED_WALLET_MISMATCH');
      requireCondition(options.wallet.supported_networks.includes(launch.network),'UNSUPPORTED_WALLET_NETWORK');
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
          requireCondition(clock!==null&&typeof clock==='object'&&!Array.isArray(clock),'INVALID_QUOTE_CLOCK');
          const nowFn=clock.now;
          requireCondition(typeof nowFn==='function','INVALID_QUOTE_CLOCK');
          const reading:unknown=nowFn.call(clock);
          requireCondition(reading!==null&&typeof reading==='object'&&!Array.isArray(reading),'INVALID_QUOTE_CLOCK');
          const getTimeFn=(reading as Date).getTime;
          requireCondition(typeof getTimeFn==='function','INVALID_QUOTE_CLOCK');
          const ms:unknown=getTimeFn.call(reading);
          requireCondition(typeof ms==='number'&&Number.isFinite(ms)&&Math.abs(ms)<=8.64e15,'INVALID_QUOTE_CLOCK');
          now=ms;
        }
        requireCondition(now>=Date.parse(launch.quote.quoted_at)&&now<Date.parse(launch.expires_at),'EXPIRED_OR_STALE_QUOTE');
      } catch (error) {
        // Nothing was shown or signed yet, so a refused check must not use up the intent:
        // a browser clock a little behind quoted_at is inside the window seconds later.
        attempts.delete(envelope.intent_id);
        throw error;
      }
      requireCondition(await confirmReview.call(options,structuredClone(launch.review))===true,'EXPLICIT_USER_APPROVAL_REQUIRED');
      const mint_signer=await resolveMintSigner.call(options,structuredClone(launch));
      const result=await bridge.executeReviewedLaunch({launch,approval:{intent_id:launch.intent_id,message_hash:launch.message_hash,user_approved:true},mint_signer,
        recordSigned:submission=>recordSigned.call(options,launch.intent_id,{transaction_signature:submission.signature,message_hash:submission.message_hash}),submitSigned:submission=>submitSigned.call(options,submission)});
      return {transaction_signature:result.submission.signature,outcome:result.status};
    }
  };
}
