import { Connection,Message,PublicKey,VersionedTransaction } from '@solana/web3.js';
import { LaunchError,requireCondition } from './metadata.js';
import type { LaunchRpc,ReceiptRpc,Lamports,SimulationQuote } from './types.js';
function numberLamports(value:number):Lamports{requireCondition(Number.isSafeInteger(value)&&value>=0,'UNSAFE_RPC_LAMPORT_AMOUNT');return String(value) as Lamports;}
function safeSlot(value:unknown,code:string):number{requireCondition(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0,code);return value;}
function denseStrings(value:unknown,code:string):string[]{
  requireCondition(Array.isArray(value)&&value.length>0,code);
  const out:string[]=[];
  for(let i=0;i<value.length;i++){
    requireCondition(i in value&&typeof value[i]==='string'&&value[i].length>0,code);
    out.push(value[i] as string);
  }
  return out;
}
const BASE64_PATTERN=/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONFIRMATION_STATUSES=new Set(['processed','confirmed','finalized']);
/** Adapt an existing configured RPC connection. This wrapper exposes no signing, transport or wallet methods. */
export function createSolanaRpcAdapters(connection:Connection):{launch:LaunchRpc;receipt:ReceiptRpc}{
  const launch:LaunchRpc={
    getGenesisHash:()=>connection.getGenesisHash(),
    getProgramAccount:async program=>{
      const account=await connection.getAccountInfo(new PublicKey(program),'confirmed');
      if(account===null||account===undefined)return null;
      requireCondition(typeof account==='object'&&!Array.isArray(account)&&typeof account.executable==='boolean','INVALID_PROGRAM_ACCOUNT');
      return {executable:account.executable};
    },
    getLatestBlockhash:async()=>{
      const value=await connection.getLatestBlockhash('confirmed');
      requireCondition(value!=null&&typeof value==='object'&&!Array.isArray(value)&&typeof value.blockhash==='string'&&value.blockhash.length>0&&Number.isSafeInteger(value.lastValidBlockHeight)&&value.lastValidBlockHeight>=0,'INVALID_BLOCKHASH_RESPONSE');
      return {blockhash:value.blockhash,last_valid_block_height:value.lastValidBlockHeight};
    },
    getBlockHeight:()=>connection.getBlockHeight('confirmed'),
    getFeeForMessage:async bytes=>{
      requireCondition(typeof bytes==='string'&&bytes.length>0&&BASE64_PATTERN.test(bytes),'INVALID_MESSAGE_BASE64');
      let message:Message;
      try{message=Message.from(Buffer.from(bytes,'base64'));}catch{throw new LaunchError('INVALID_MESSAGE_BASE64');}
      const result=await connection.getFeeForMessage(message,'confirmed');
      requireCondition(result!=null&&typeof result==='object'&&Object.hasOwn(result,'value'),'INVALID_FEE_RESPONSE');
      return result.value===null?null:numberLamports(result.value);
    },
    async simulateAndQuote(transaction){
      requireCondition(transaction!=null&&typeof transaction==='object'&&transaction.feePayer!=null,'MISSING_PAYER');
      const message=transaction.compileMessage();
      const addresses=message.accountKeys.filter((_,i)=>message.isAccountWritable(i));
      const payerIndex=addresses.findIndex(key=>key.equals(transaction.feePayer!));
      requireCondition(payerIndex>=0,'MISSING_PAYER');
      const before=await connection.getMultipleAccountsInfoAndContext(addresses,{commitment:'confirmed'});
      requireCondition(before!=null&&typeof before==='object'&&before.context!=null&&typeof before.context==='object'&&Number.isSafeInteger(before.context.slot)&&before.context.slot>=0&&Array.isArray(before.value),'INVALID_ACCOUNT_SNAPSHOT');
      const payerAccount=before.value[payerIndex];
      requireCondition(payerAccount===null||payerAccount===undefined||(typeof payerAccount==='object'&&!Array.isArray(payerAccount)),'INVALID_ACCOUNT_SNAPSHOT');
      const balance=payerAccount==null?0:payerAccount.lamports;
      const base:SimulationQuote={err:null,account_rent_lamports:null,wallet_balance_lamports:numberLamports(balance),rent_source:'simulation_account_allocations'};
      const simulation=await connection.simulateTransaction(new VersionedTransaction(message),{sigVerify:false,replaceRecentBlockhash:false,commitment:'confirmed',minContextSlot:before.context.slot,accounts:{encoding:'base64',addresses:addresses.map(key=>key.toBase58())}});
      requireCondition(simulation!=null&&typeof simulation==='object'&&simulation.value!=null&&typeof simulation.value==='object'&&Object.hasOwn(simulation.value,'err')&&simulation.value.err!==undefined,'INVALID_SIMULATION_RESULT');
      if(simulation.value.err!==null)return {...base,err:simulation.value.err};
      const after=simulation.value.accounts;
      if(!Array.isArray(after)||after.length!==addresses.length||before.value.length!==addresses.length)return base;
      let rent=0n;
      for(let i=0;i<addresses.length;i++){
        if(i===payerIndex)continue;
        const previous=before.value[i];const current=after[i];
        if(!previous&&!current)continue;
        if(previous){if(!current||typeof current!=='object'||Array.isArray(current)||numberLamports(previous.lamports)!==numberLamports(current.lamports))return base;continue;}
        if(!current||typeof current!=='object'||Array.isArray(current)||current.executable!==false||!Array.isArray(current.data)||current.data.length!==2||typeof current.data[0]!=='string'||current.data[1]!=='base64'||!BASE64_PATTERN.test(current.data[0]))return base;
        const data=Buffer.from(current.data[0]!,'base64');
        const expectedRent=await connection.getMinimumBalanceForRentExemption(data.length,'confirmed');
        // Anything besides runtime account allocation rent is an unexplained debit and blocks preparation.
        if(numberLamports(current.lamports)!==numberLamports(expectedRent))return base;
        rent+=BigInt(expectedRent);
      }
      const fee=await connection.getFeeForMessage(message,'confirmed');
      const payerAfter=after[payerIndex];
      if(!fee||typeof fee!=='object'||fee.value===null||fee.value===undefined||!payerAfter||typeof payerAfter!=='object'||Array.isArray(payerAfter))return base;
      const paid=BigInt(numberLamports(balance))-BigInt(numberLamports(payerAfter.lamports));
      if(paid!==rent+BigInt(numberLamports(fee.value)))return base;
      return {...base,account_rent_lamports:String(rent) as Lamports};
    }
  };
  const receipt:ReceiptRpc={
    getGenesisHash:()=>connection.getGenesisHash(),
    async getSignatureStatus(signature){
      const result=await connection.getSignatureStatuses([signature],{searchTransactionHistory:true});
      requireCondition(Array.isArray(result?.value),'INVALID_SIGNATURE_STATUS');
      const value=result.value[0];
      if(!value)return null;
      requireCondition(typeof value==='object'&&!Array.isArray(value)&&Object.hasOwn(value,'err')&&value.err!==undefined,'INVALID_SIGNATURE_STATUS');
      requireCondition(value.confirmationStatus===undefined||value.confirmationStatus===null||(typeof value.confirmationStatus==='string'&&CONFIRMATION_STATUSES.has(value.confirmationStatus)),'INVALID_SIGNATURE_STATUS');
      return {confirmation_status:value.confirmationStatus??null,err:value.err,slot:safeSlot(value.slot,'INVALID_STATUS_SLOT')};
    },
    async getTransaction(signature){
      const result=await connection.getTransaction(signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
      if(!result)return null;
      // Missing meta or meta.err does not prove execution success. Keep this lookup inconclusive.
      if(!result.meta||typeof result.meta!=='object'||Array.isArray(result.meta)||!Object.hasOwn(result.meta,'err')||result.meta.err===undefined)return null;
      const slot=safeSlot(result.slot,'INVALID_TRANSACTION_SLOT');
      requireCondition(result.transaction!=null&&typeof result.transaction==='object'&&!Array.isArray(result.transaction),'INVALID_TRANSACTION_SIGNATURES');
      const signatures=denseStrings(result.transaction.signatures,'INVALID_TRANSACTION_SIGNATURES');
      const message=result.transaction.message;
      requireCondition(message!=null&&typeof message==='object'&&typeof message.serialize==='function','MALFORMED_TRANSACTION_MESSAGE');
      let serialized:unknown;
      try{serialized=message.serialize();}catch{throw new LaunchError('MALFORMED_TRANSACTION_MESSAGE');}
      const typedArrayTag=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),Symbol.toStringTag)?.get;
      requireCondition(typedArrayTag?.call(serialized)==='Uint8Array','MALFORMED_TRANSACTION_MESSAGE');
      let message_base64:string;
      try{message_base64=Buffer.from(Uint8Array.from(serialized as Uint8Array)).toString('base64');}
      catch{throw new LaunchError('MALFORMED_TRANSACTION_MESSAGE');}
      return {message_base64,signatures,meta_err:result.meta.err,slot};
    },
    async getAccount(address,minimum_slot){
      requireCondition(Number.isSafeInteger(minimum_slot)&&minimum_slot>=0,'STALE_ACCOUNT_CONTEXT');
      const result=await connection.getAccountInfoAndContext(new PublicKey(address),{commitment:'finalized',minContextSlot:minimum_slot});
      requireCondition(result!=null&&typeof result==='object'&&result.context!=null&&typeof result.context==='object'&&Number.isSafeInteger(result.context.slot)&&result.context.slot>=minimum_slot,'STALE_ACCOUNT_CONTEXT');
      return result.value??null;
    }
  };
  return {launch,receipt};
}
