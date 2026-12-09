import { ComputeBudgetProgram, PublicKey, Transaction } from '@solana/web3.js';
import { PUMP_SDK, PUMP_PROGRAM_ID, pumpIdl } from '@pump-fun/pump-sdk';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { LaunchError, canonicalJson, cloneStructured, sha256, requireCondition, validateText, validatePublicHttps } from './metadata.js';
import type { LaunchInput, LaunchRpc, Clock, PreparedLaunch, Quote, LaunchReview, Lamports } from './types.js';
export const OFFICIAL_PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const TOKEN_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const COMPUTE_UNIT_LIMIT = 400_000;
export const QUOTE_TTL_MS = 60_000;
const SYSTEM_CLOCK: Clock = { now: () => new Date() };
const INPUT_KEYS = ['intent_id','agent_id','agent_version','wallet_public_key','mint_address','network','expected_genesis_hash','name','symbol','metadata_uri','metadata_hash','expires_at','max_user_spend_lamports'] as const;
const PREPARED_KEYS = [...INPUT_KEYS,'mode','parameters_hash','message_hash','unsigned_message_base64','unsigned_transaction_base64','required_signer_public_keys','blockhash','last_valid_block_height','quote','review'] as const;
const QUOTE_KEYS = ['platform_fee_lamports','initial_buy_lamports','tip_lamports','account_rent_lamports','network_fee_lamports','estimated_total_lamports','max_user_spend_lamports','wallet_balance_lamports','quoted_at','expires_at','fee_includes_priority','rent_source'] as const;
function parsePublicKey(value: unknown, code: string): PublicKey {
  requireCondition(typeof value === 'string', code);
  try {
    const key = new PublicKey(value);
    requireCondition(key.toBase58() === value && !key.equals(PublicKey.default), code);
    return key;
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    throw new LaunchError(code);
  }
}
export function launchInput(launch: LaunchInput): LaunchInput {
  return Object.fromEntries(INPUT_KEYS.map(key => [key,launch[key]])) as unknown as LaunchInput;
}
export function lamports(value:unknown, code = 'INVALID_LAMPORTS'): bigint {
  requireCondition(typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value), code);
  const amount = BigInt(value); requireCondition(amount <= 18_446_744_073_709_551_615n,code); return amount;
}
export function validateLaunchInput(input:LaunchInput):void {
  requireCondition(input !== null && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(key=>INPUT_KEYS.includes(key as typeof INPUT_KEYS[number])), 'UNKNOWN_LAUNCH_FIELD');
  validateText(input.intent_id,128,'INVALID_INTENT'); validateText(input.agent_id,128,'INVALID_AGENT');
  requireCondition(Number.isSafeInteger(input.agent_version) && input.agent_version > 0,'INVALID_AGENT_VERSION');
  requireCondition(input.network === 'mainnet-beta' || input.network === 'devnet','UNSUPPORTED_NETWORK');
  validateText(input.expected_genesis_hash,128,'INVALID_NETWORK_GENESIS');
  const wallet = parsePublicKey(input.wallet_public_key, 'INVALID_MINT_OR_WALLET');
  const mint = parsePublicKey(input.mint_address, 'INVALID_MINT_OR_WALLET');
  requireCondition(!mint.equals(wallet),'INVALID_MINT_OR_WALLET');
  validateText(input.name,32,'INVALID_NAME'); validateText(input.symbol,13,'INVALID_SYMBOL'); validatePublicHttps(input.metadata_uri,200);
  requireCondition(typeof input.metadata_hash === 'string' && /^sha256:[0-9a-f]{64}$/.test(input.metadata_hash),'INVALID_METADATA_HASH');
  requireCondition(typeof input.expires_at === 'string' && Number.isFinite(Date.parse(input.expires_at)) && new Date(input.expires_at).toISOString() === input.expires_at,'INVALID_EXPIRY');
  lamports(input.max_user_spend_lamports);
  requireCondition(PUMP_PROGRAM_ID.toBase58() === OFFICIAL_PUMP_PROGRAM && pumpIdl.address === OFFICIAL_PUMP_PROGRAM && TOKEN_2022_PROGRAM_ID.toBase58() === TOKEN_PROGRAM,'SDK_PROGRAM_MISMATCH');
}
export async function hashLaunchParameters(input:LaunchInput):Promise<string> {
  return sha256(canonicalJson({...launchInput(input),mode:'creation_only',pump_program:OFFICIAL_PUMP_PROGRAM,token_program:TOKEN_PROGRAM,decimals:6,compute_unit_limit:COMPUTE_UNIT_LIMIT}));
}
async function buildUnsigned(input:LaunchInput,blockhash:string):Promise<Transaction> {
  const wallet = new PublicKey(input.wallet_public_key);
  const instruction = await PUMP_SDK.createV2Instruction({mint:new PublicKey(input.mint_address),name:input.name,symbol:input.symbol,uri:input.metadata_uri,creator:wallet,user:wallet,mayhemMode:false,cashback:false,holderReward:false});
  requireCondition(instruction.programId.toBase58() === OFFICIAL_PUMP_PROGRAM,'SDK_PROGRAM_MISMATCH');
  return new Transaction({feePayer:wallet,recentBlockhash:blockhash}).add(ComputeBudgetProgram.setComputeUnitLimit({units:COMPUTE_UNIT_LIMIT}),instruction);
}
function reviewFor(input:LaunchInput,parameters_hash:string,message_hash:string,signers:string[],last_valid_block_height:number,quote:Quote):LaunchReview {
  return {intent_id:input.intent_id,network:input.network,wallet_public_key:input.wallet_public_key,creator_public_key:input.wallet_public_key,mint_address:input.mint_address,name:input.name,symbol:input.symbol,metadata_uri:input.metadata_uri,metadata_hash:input.metadata_hash,mode:'creation_only',token_program:TOKEN_PROGRAM,decimals:6,mayhem:false,holder_rewards:false,cashback:false,required_signer_public_keys:signers,message_hash,parameters_hash,last_valid_block_height,expires_at:input.expires_at,quote,warning:'Public token metadata is permanent. SOL account rent and network fees are paid by your wallet; failed transactions may still cost fees. This token does not grant equity, revenue or guaranteed value.'};
}
/** Like verifyLaunchReceipt's clock read: a malformed injected clock is a LaunchError, not a TypeError.
 * Duck-typed rather than instanceof Date, since the browser bundle may get a Date from another realm. */
function quoteTime(clock:Clock):{ ms: number; iso: string } {
  requireCondition(clock !== null && typeof clock === 'object' && !Array.isArray(clock),'INVALID_QUOTE_CLOCK');
  const nowFn=clock.now;
  requireCondition(typeof nowFn === 'function','INVALID_QUOTE_CLOCK');
  const now:unknown=nowFn.call(clock);
  requireCondition(now !== null && typeof now === 'object' && !Array.isArray(now),'INVALID_QUOTE_CLOCK');
  const getTimeFn=(now as Date).getTime;
  const toIsoFn=(now as Date).toISOString;
  requireCondition(typeof getTimeFn === 'function' && typeof toIsoFn === 'function','INVALID_QUOTE_CLOCK');
  const ms=getTimeFn.call(now);
  requireCondition(typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15,'INVALID_QUOTE_CLOCK');
  const expectedIso=new Date(ms).toISOString();
  const iso=toIsoFn.call(now);
  requireCondition(typeof iso === 'string' && iso === expectedIso,'INVALID_QUOTE_CLOCK');
  return { ms, iso: expectedIso };
}
export async function prepareLaunch(input:LaunchInput,rpc:LaunchRpc,clock:Clock=SYSTEM_CLOCK):Promise<PreparedLaunch> {
  input=cloneStructured(input,'INVALID_LAUNCH_INPUT');
  validateLaunchInput(input);
  const now=quoteTime(clock); const expiry=Date.parse(input.expires_at);
  requireCondition(expiry > now.ms && expiry <= now.ms+QUOTE_TTL_MS,'EXPIRED_OR_STALE_QUOTE');
  requireCondition(await rpc.getGenesisHash() === input.expected_genesis_hash,'NETWORK_GENESIS_MISMATCH');
  requireCondition((await rpc.getProgramAccount(OFFICIAL_PUMP_PROGRAM))?.executable === true,'PUMP_PROGRAM_UNAVAILABLE');
  const latest=await rpc.getLatestBlockhash();
  requireCondition(latest !== null && typeof latest === 'object' && !Array.isArray(latest),'INVALID_BLOCKHASH');
  const lastValidBlockHeight=latest.last_valid_block_height;
  const blockhash=latest.blockhash;
  requireCondition(Number.isSafeInteger(lastValidBlockHeight) && lastValidBlockHeight >= 0,'INVALID_BLOCK_HEIGHT');
  parsePublicKey(blockhash, 'INVALID_BLOCKHASH');
  const transaction=await buildUnsigned(input,blockhash);
  const message=transaction.compileMessage(); const bytes=message.serialize();
  const unsigned_message_base64=Buffer.from(bytes).toString('base64');
  const unsignedTransactionBytes=transaction.serialize({requireAllSignatures:false,verifySignatures:false});
  const unsigned_transaction_base64=unsignedTransactionBytes.toString('base64');
  const simulation=await rpc.simulateAndQuote(Transaction.from(unsignedTransactionBytes));
  requireCondition(simulation !== null && typeof simulation === 'object' && !Array.isArray(simulation) && simulation.err === null,'SIMULATION_FAILED');
  const accountRentLamports=simulation.account_rent_lamports;
  const walletBalanceLamports=simulation.wallet_balance_lamports;
  const rentSource=simulation.rent_source;
  requireCondition(accountRentLamports !== null && rentSource === 'simulation_account_allocations','INCOMPLETE_RENT_QUOTE');
  const fee=await rpc.getFeeForMessage(unsigned_message_base64);
  requireCondition(fee !== null,'INCOMPLETE_NETWORK_QUOTE');
  const rent=lamports(accountRentLamports); const networkFee=lamports(fee); const total=rent+networkFee;
  requireCondition(total <= lamports(input.max_user_spend_lamports),'MAX_SPEND_EXCEEDED');
  requireCondition(total <= lamports(walletBalanceLamports),'INSUFFICIENT_WALLET_BALANCE');
  const blockHeight=await rpc.getBlockHeight();
  requireCondition(quoteTime(clock).ms < expiry && Number.isSafeInteger(blockHeight) && blockHeight >= 0 && blockHeight <= lastValidBlockHeight,'EXPIRED_TRANSACTION');
  const required_signer_public_keys=message.accountKeys.slice(0,message.header.numRequiredSignatures).map(key=>key.toBase58());
  requireCondition(canonicalJson(required_signer_public_keys) === canonicalJson([input.wallet_public_key,input.mint_address]),'UNEXPECTED_SIGNERS');
  const parameters_hash=await hashLaunchParameters(input); const message_hash=await sha256(bytes);
  const quote:Quote={platform_fee_lamports:'0',initial_buy_lamports:'0',tip_lamports:'0',account_rent_lamports:accountRentLamports,network_fee_lamports:fee,estimated_total_lamports:String(total) as Lamports,max_user_spend_lamports:input.max_user_spend_lamports,wallet_balance_lamports:walletBalanceLamports,quoted_at:now.iso,expires_at:input.expires_at,fee_includes_priority:true,rent_source:'simulation_account_allocations'};
  return {...input,mode:'creation_only',parameters_hash,message_hash,unsigned_message_base64,unsigned_transaction_base64,required_signer_public_keys,blockhash,last_valid_block_height:lastValidBlockHeight,quote,review:reviewFor(input,parameters_hash,message_hash,required_signer_public_keys,lastValidBlockHeight,quote)};
}
/** Reconstructs the exact official-SDK message; do not trust a caller-supplied hash alone. */
export async function validatePreparedLaunch(launch:PreparedLaunch):Promise<void> {
  requireCondition(launch !== null && typeof launch === 'object' && !Array.isArray(launch), 'UNKNOWN_LAUNCH_FIELD');
  launch=cloneStructured(launch,'INVALID_LAUNCH_STATE');
  requireCondition(launch !== null && typeof launch === 'object' && !Array.isArray(launch) && Object.keys(launch).every(key=>PREPARED_KEYS.includes(key as typeof PREPARED_KEYS[number])), 'UNKNOWN_LAUNCH_FIELD');
  const input=launchInput(launch); validateLaunchInput(input);
  parsePublicKey(launch.blockhash, 'INVALID_BLOCKHASH');
  const expected=await buildUnsigned(input,launch.blockhash); const expectedMessage=expected.serializeMessage();
  requireCondition(launch.mode === 'creation_only' && await hashLaunchParameters(input) === launch.parameters_hash,'PARAMETERS_MISMATCH');
  requireCondition(Buffer.from(expectedMessage).toString('base64') === launch.unsigned_message_base64 && await sha256(expectedMessage) === launch.message_hash,'MESSAGE_MISMATCH');
  requireCondition(expected.serialize({requireAllSignatures:false,verifySignatures:false}).toString('base64') === launch.unsigned_transaction_base64,'UNSIGNED_TRANSACTION_MISMATCH');
  requireCondition(canonicalJson(launch.required_signer_public_keys) === canonicalJson([input.wallet_public_key,input.mint_address]),'SIGNERS_MISMATCH');
  requireCondition(Number.isSafeInteger(launch.last_valid_block_height) && launch.last_valid_block_height >= 0,'INVALID_BLOCK_HEIGHT');
  const q=launch.quote;
  requireCondition(q !== null && typeof q === 'object' && !Array.isArray(q) && Object.keys(q).every(key=>QUOTE_KEYS.includes(key as typeof QUOTE_KEYS[number])), 'QUOTE_MISMATCH');
  const total=lamports(q.account_rent_lamports)+lamports(q.network_fee_lamports);
  requireCondition(q.platform_fee_lamports === '0' && q.initial_buy_lamports === '0' && q.tip_lamports === '0' && q.fee_includes_priority === true && q.rent_source === 'simulation_account_allocations' && String(total) === q.estimated_total_lamports && q.max_user_spend_lamports === input.max_user_spend_lamports && total <= lamports(q.max_user_spend_lamports) && total <= lamports(q.wallet_balance_lamports),'QUOTE_MISMATCH');
  requireCondition(q.expires_at === input.expires_at && typeof q.quoted_at === 'string' && Number.isFinite(Date.parse(q.quoted_at)) && new Date(q.quoted_at).toISOString() === q.quoted_at && Date.parse(q.expires_at)>Date.parse(q.quoted_at) && Date.parse(q.expires_at)-Date.parse(q.quoted_at)<=QUOTE_TTL_MS,'STALE_QUOTE');
  requireCondition(canonicalJson(launch.review) === canonicalJson(reviewFor(input,launch.parameters_hash,launch.message_hash,launch.required_signer_public_keys,launch.last_valid_block_height,q)),'REVIEW_MISMATCH');
}
