import {Connection} from '@solana/web3.js';
import bs58 from 'bs58';
import {LaunchError,requireCondition,validateText} from '../metadata.js';
import type {Lamports} from '../types.js';
import type {EconomyReceiptRpc,InstructionDto} from './types.js';
const CONFIRMATION_STATUSES=new Set(['processed','confirmed','finalized']);
function safe(value:number):Lamports{requireCondition(Number.isSafeInteger(value)&&value>=0,'UNSAFE_RPC_LAMPORT_AMOUNT');return String(value) as Lamports;}
function safeSlot(value:unknown,code:string):number{requireCondition(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0,code);return value;}
// bs58 decoding is quadratic in input length, so cap before decoding like
// the signature readers do: a 60,000-character inner-data string took ~36s
// to decode locally before being refused. Inner data in a fee-distribution
// transaction is a transfer or a pump event (a few hundred bytes; a whole
// Solana transaction is at most 1,232 wire bytes, under 1,700 base58
// characters), so 4,096 characters leaves wide headroom while bounding the
// decode a hostile or corrupted RPC response can force.
const MAX_INNER_DATA_BASE58_LENGTH=4096;
function decodeInnerData(value:unknown):string{requireCondition(typeof value==='string'&&value.length<=MAX_INNER_DATA_BASE58_LENGTH,'MALFORMED_INNER_INSTRUCTION_DATA');try{return Buffer.from(bs58.decode(value)).toString('base64');}catch{throw new LaunchError('MALFORMED_INNER_INSTRUCTION_DATA');}}
// instanceof Uint8Array fails for a Uint8Array from another realm, and
// Uint8Array.from() invokes user-defined [Symbol.iterator] on subclasses;
// snapshot through %TypedArray% intrinsic slots inside try/catch so revoked
// Proxies, detached buffers, and out-of-bounds resized views fail closed.
const typedArrayProto=Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
const typedArrayTag=Object.getOwnPropertyDescriptor(typedArrayProto,Symbol.toStringTag)!.get!;
const typedArrayLength=Object.getOwnPropertyDescriptor(typedArrayProto,'length')!.get!;
const typedArraySet=typedArrayProto.set;
function snapshotUint8Array(value:unknown,code:string):Uint8Array{
 try{
  if(typedArrayTag.call(value)!=='Uint8Array')throw new TypeError();
  const length=typedArrayLength.call(value) as number;
  const copy=new Uint8Array(new ArrayBuffer(length));
  typedArraySet.call(copy,value as Uint8Array);
  return copy;
 }catch{
  throw new LaunchError(code);
 }
}
function denseArray<T>(value:unknown,code:string):T[]{
 requireCondition(Array.isArray(value),code);
 const out:T[]=[];
 for(let i=0;i<value.length;i++){
  requireCondition(i in value,code);
  out.push(value[i] as T);
 }
 return out;
}
/** Reuses the host's existing configured Helius/Solana Connection. No new RPC URL, key, signing or send capability. */
export function createEconomyRpcAdapter(connection:Connection):EconomyReceiptRpc {
 return {
  // Every other answer this adapter returns is shape-checked before it
  // reaches a caller; the genesis hash was the one passthrough, so a
  // malformed RPC reply (a number, an object, an empty string) was
  // served as-is by the read-only /economy/genesis route instead of
  // failing closed. No base58 format check, matching the launch and
  // receipt adapters, so fake fixture genesis values stay valid.
  async getGenesisHash(){
   const genesis=await connection.getGenesisHash();
   // Same text standard receipt.ts applies to genesis_hash: blank,
   // untrimmed, control-bearing, lone-surrogate and oversize answers
   // fail closed too, not just non-string/empty ones.
   validateText(genesis,256,'INVALID_GENESIS_HASH');
   return genesis;
  },
  async getSignatureStatus(signature){
   const result=await connection.getSignatureStatuses([signature],{searchTransactionHistory:true});
   requireCondition(result!=null&&typeof result==='object'&&!Array.isArray(result),'INVALID_SIGNATURE_STATUS');
   const values=result.value;
   requireCondition(Array.isArray(values),'INVALID_SIGNATURE_STATUS');
   if(values.length===0)return null;
   // One signature was asked for; extra statuses are not evidence about it,
   // as the launch receipt adapter already refuses.
   requireCondition(values.length===1&&0 in values,'INVALID_SIGNATURE_STATUS');
   const value=values[0];
   if(value===null||value===undefined)return null;
   requireCondition(typeof value==='object'&&!Array.isArray(value)&&Object.hasOwn(value,'err'),'INVALID_SIGNATURE_STATUS');
   const err=value.err;
   requireCondition(err!==undefined,'INVALID_SIGNATURE_STATUS');
   const confirmationStatus=value.confirmationStatus;
   requireCondition(confirmationStatus===undefined||confirmationStatus===null||(typeof confirmationStatus==='string'&&CONFIRMATION_STATUSES.has(confirmationStatus)),'INVALID_SIGNATURE_STATUS');
   return {confirmation_status:confirmationStatus??null,err,slot:safeSlot(value.slot,'INVALID_STATUS_SLOT')};
  },
  async getFeeTransaction(signature){
   const result=await connection.getTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
   if(result===null||result===undefined)return null;
   requireCondition(typeof result==='object'&&!Array.isArray(result),'MALFORMED_TRANSACTION_MESSAGE');
   const meta=result.meta;
   if(!meta||typeof meta!=='object'||Array.isArray(meta)||!Object.hasOwn(meta,'err'))return null;
   const metaErr=meta.err;
   if(metaErr===undefined)return null;
   const slot=safeSlot(result.slot,'INVALID_TRANSACTION_SLOT');
   const tx=result.transaction;
   requireCondition(tx!=null&&typeof tx==='object'&&!Array.isArray(tx),'INVALID_TRANSACTION_SIGNATURES');
   const signatures=denseArray<unknown>(tx.signatures,'INVALID_TRANSACTION_SIGNATURES');
   requireCondition(signatures.length>0&&signatures.every((sig):sig is string=>typeof sig==='string'&&sig.length>0),'INVALID_TRANSACTION_SIGNATURES');
   const message=tx.message;
   requireCondition(message!=null&&typeof message==='object'&&typeof message.getAccountKeys==='function'&&typeof message.isAccountSigner==='function'&&typeof message.isAccountWritable==='function','MALFORMED_TRANSACTION_MESSAGE');
   const keys=message.getAccountKeys({accountKeysFromLookups:meta.loadedAddresses});
   requireCondition(keys!=null&&typeof keys==='object'&&typeof keys.get==='function'&&Number.isSafeInteger(keys.length)&&keys.length>=0,'MALFORMED_TRANSACTION_MESSAGE');
   const account=(index:number)=>{requireCondition(typeof index==='number'&&Number.isSafeInteger(index)&&index>=0&&index<keys.length,'MISSING_TRANSACTION_ACCOUNT');const key=keys.get(index) as {toBase58?:unknown}|undefined;requireCondition(key!=null&&typeof key==='object','MISSING_TRANSACTION_ACCOUNT');const toBase58=key.toBase58;requireCondition(typeof toBase58==='function','MALFORMED_TRANSACTION_MESSAGE');const encoded=toBase58.call(key);requireCondition(typeof encoded==='string'&&encoded.length>0,'MALFORMED_TRANSACTION_MESSAGE');return encoded;};
   const flag=(value:unknown)=>{requireCondition(typeof value==='boolean','MALFORMED_TRANSACTION_MESSAGE');return value;};
   const preBalances=denseArray<number>(meta.preBalances,'INCOMPLETE_TRANSACTION_BALANCES');
   const postBalances=denseArray<number>(meta.postBalances,'INCOMPLETE_TRANSACTION_BALANCES');
   requireCondition(preBalances.length===keys.length&&postBalances.length===keys.length,'INCOMPLETE_TRANSACTION_BALANCES');
   const compiled=denseArray<{programIdIndex:number;accountKeyIndexes:unknown;data:Uint8Array}>(message.compiledInstructions,'MALFORMED_TRANSACTION_MESSAGE');
   const instructions:InstructionDto[]=compiled.map(ix=>{
    requireCondition(ix!==null&&typeof ix==='object','MALFORMED_TRANSACTION_MESSAGE');
    const ixBytes=snapshotUint8Array(ix.data,'MALFORMED_TRANSACTION_MESSAGE');
    const accountIndexes=denseArray<number>(ix.accountKeyIndexes,'MALFORMED_TRANSACTION_MESSAGE');
    const data_base64=Buffer.from(ixBytes).toString('base64');
    return {program_id:account(ix.programIdIndex),accounts:accountIndexes.map(index=>({public_key:account(index),is_signer:flag(message.isAccountSigner(index)),is_writable:flag(message.isAccountWritable(index))})),data_base64};
   });
   let inner_instructions=null;
   const rawInner=meta.innerInstructions;
   if(rawInner!=null){
    const rawGroups=denseArray<{index:number;instructions:unknown}>(rawInner,'MALFORMED_INNER_INSTRUCTION');
    const seenGroups=new Set<number>();
    inner_instructions=rawGroups.flatMap(group=>{
     requireCondition(group!==null&&typeof group==='object','MALFORMED_INNER_INSTRUCTION');
     const groupIndex=group.index;
     requireCondition(Number.isSafeInteger(groupIndex)&&groupIndex>=0&&groupIndex<instructions.length&&!seenGroups.has(groupIndex),'MALFORMED_INNER_INSTRUCTION');
     seenGroups.add(groupIndex);
     const groupInstructions=denseArray<{programIdIndex:number;accounts:unknown;data:unknown}>(group.instructions,'MALFORMED_INNER_INSTRUCTION');
     return groupInstructions.map(ix=>{
      requireCondition(ix!==null&&typeof ix==='object','MALFORMED_INNER_INSTRUCTION');
      const ixAccounts=denseArray<number>(ix.accounts,'MALFORMED_INNER_INSTRUCTION');
      return {top_level_index:groupIndex,program_id:account(ix.programIdIndex),accounts:ixAccounts.map(account),data_base64:decodeInnerData(ix.data)};
     });
    });
   }
   return {slot,signatures:signatures as string[],fee_payer:account(0),meta_err:metaErr,network_fee_lamports:safe(meta.fee),instructions,inner_instructions,
    balances:Array.from({length:keys.length},(_,index)=>({address:account(index),pre_lamports:safe(preBalances[index]!),post_lamports:safe(postBalances[index]!)}))};
  }
 };
}
