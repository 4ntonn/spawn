import {Connection} from '@solana/web3.js';
import bs58 from 'bs58';
import {LaunchError,requireCondition} from '../metadata.js';
import type {Lamports} from '../types.js';
import type {EconomyReceiptRpc,InstructionDto} from './types.js';
function safe(value:number):Lamports{requireCondition(Number.isSafeInteger(value)&&value>=0,'UNSAFE_RPC_LAMPORT_AMOUNT');return String(value) as Lamports;}
function safeSlot(value:unknown,code:string):number{requireCondition(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0,code);return value;}
function decodeInnerData(value:unknown):string{requireCondition(typeof value==='string','MALFORMED_INNER_INSTRUCTION_DATA');try{return Buffer.from(bs58.decode(value)).toString('base64');}catch{throw new LaunchError('MALFORMED_INNER_INSTRUCTION_DATA');}}
/** Reuses the host's existing configured Helius/Solana Connection. No new RPC URL, key, signing or send capability. */
export function createEconomyRpcAdapter(connection:Connection):EconomyReceiptRpc {
 return {
  getGenesisHash:()=>connection.getGenesisHash(),
  async getSignatureStatus(signature){const result=await connection.getSignatureStatuses([signature],{searchTransactionHistory:true});requireCondition(Array.isArray(result?.value),'INVALID_SIGNATURE_STATUS');const value=result.value[0];if(!value)return null;return {confirmation_status:value.confirmationStatus??null,err:value.err,slot:safeSlot(value.slot,'INVALID_STATUS_SLOT')};},
  async getFeeTransaction(signature){
   const result=await connection.getTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});if(!result?.meta)return null;
   const slot=safeSlot(result.slot,'INVALID_TRANSACTION_SLOT');
   const message=result.transaction.message,keys=message.getAccountKeys({accountKeysFromLookups:result.meta.loadedAddresses});
   const account=(index:number)=>{const key=keys.get(index);requireCondition(key,'MISSING_TRANSACTION_ACCOUNT');return key.toBase58();};
   requireCondition(Array.isArray(result.meta.preBalances)&&Array.isArray(result.meta.postBalances)&&result.meta.preBalances.length===keys.length&&result.meta.postBalances.length===keys.length,'INCOMPLETE_TRANSACTION_BALANCES');
   const instructions:InstructionDto[]=message.compiledInstructions.map(ix=>({program_id:account(ix.programIdIndex),accounts:ix.accountKeyIndexes.map(index=>({public_key:account(index),is_signer:message.isAccountSigner(index),is_writable:message.isAccountWritable(index)})),data_base64:Buffer.from(ix.data).toString('base64')}));
   let inner_instructions=null;
   if(result.meta.innerInstructions!=null){
    requireCondition(Array.isArray(result.meta.innerInstructions),'MALFORMED_INNER_INSTRUCTION');
    inner_instructions=result.meta.innerInstructions.flatMap(group=>{
     requireCondition(group!==null&&typeof group==='object'&&Number.isSafeInteger(group.index)&&group.index>=0&&Array.isArray(group.instructions),'MALFORMED_INNER_INSTRUCTION');
     return group.instructions.map(ix=>{
      requireCondition(ix!==null&&typeof ix==='object'&&Array.isArray(ix.accounts),'MALFORMED_INNER_INSTRUCTION');
      return {top_level_index:group.index,program_id:account(ix.programIdIndex),accounts:ix.accounts.map(account),data_base64:decodeInnerData(ix.data)};
     });
    });
   }
   return {slot,signatures:result.transaction.signatures,fee_payer:account(0),meta_err:result.meta.err,network_fee_lamports:safe(result.meta.fee),instructions,inner_instructions,
    balances:Array.from({length:keys.length},(_,index)=>({address:account(index),pre_lamports:safe(result.meta!.preBalances[index]!),post_lamports:safe(result.meta!.postBalances[index]!)}))};
  }
 };
}
