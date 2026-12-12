import type {Connection} from '@solana/web3.js';
import bs58 from 'bs58';
import {requireCondition,validateText} from '../metadata.js';
import {onlyFields,publicKey} from './policy.js';
import {createEconomyRpcAdapter} from './rpc.js';
import {createEconomyStateResolver,type EconomyStateConnection} from './state-resolver.js';
import type {Network} from '../types.js';
import type {EconomyBinding} from './types.js';

export type EconomyReadOnlyConnection=EconomyStateConnection&Pick<Connection,'getSignatureStatuses'|'getTransaction'>;
export interface EconomyReadOnlyService {fetch(request:Request):Promise<Response>}
const paths=new Set(['/economy/genesis','/economy/signature-status','/economy/transaction','/economy/state']);
const bindingFields=['economy_id','agent_id','owner_id','launch_intent_id','network','genesis_hash','mint_address','creator_public_key','launch_signature','launch_slot'] as const;
function signature(value:unknown):string {
 requireCondition(typeof value==='string'&&value.length<=128,'INVALID_ECONOMY_READ_REQUEST');
 const bytes=Buffer.from(bs58.decode(value));requireCondition(bytes.length===64&&!bytes.equals(Buffer.alloc(64))&&bs58.encode(bytes)===value,'INVALID_ECONOMY_READ_REQUEST');return value;
}
// The binding is the host's stored one (see createEconomyReadOnlyService); it is read as
// requireLedger reads it, so a binding written before #1048 with zero-width ids still resolves.
function binding(value:unknown):EconomyBinding {
 onlyFields(value as object,bindingFields,'INVALID_ECONOMY_READ_REQUEST');const input=value as EconomyBinding;
 for(const field of ['economy_id','agent_id','owner_id','launch_intent_id','genesis_hash','launch_signature'] as const)validateText(input[field],160,'INVALID_ECONOMY_READ_REQUEST',{zeroWidth:'stored'});
 publicKey(input.mint_address);publicKey(input.creator_public_key);
 requireCondition((input.network==='devnet'||input.network==='mainnet-beta')&&Number.isSafeInteger(input.launch_slot)&&input.launch_slot>=0,'INVALID_ECONOMY_READ_REQUEST');return input;
}
const noStoreHeaders={headers:{'cache-control':'no-store'}};
function failure(status:number,code:string):Response {return Response.json({error:{code}},{status,headers:{'cache-control':'no-store'}});}
function parseStrictJson(source:string):unknown {
 let offset=0;
 const invalid=():never=>{throw new Error('INVALID_ECONOMY_READ_REQUEST');};
 const ws=()=>{while(offset<source.length&&/[\t\n\r ]/.test(source[offset]!))offset++;};
 const readString=():string=>{
  const start=offset++;
  while(offset<source.length) {
   const ch=source[offset++]!;
   if(ch==='"') {
    try{return JSON.parse(source.slice(start,offset)) as string;}catch{return invalid();}
   }
   if(ch.charCodeAt(0)<0x20)invalid();
   if(ch==='\\') {
    const esc=source[offset++];
    if(esc==='u'){if(!/^[a-fA-F0-9]{4}$/.test(source.slice(offset,offset+4)))invalid();offset+=4;}
    else if(!esc||!'"\\/bfnrt'.includes(esc))invalid();
   }
  }
  return invalid();
 };
 const numRe=/-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
 const readValue=(depth:number):void=>{
  if(depth>32)invalid();
  ws();
  const ch=source[offset];
  if(ch==='{'||ch==='[') {
   if(depth>=32)invalid();
   const isObj=ch==='{',close=isObj?'}':']',keys=isObj?new Set<string>():null;
   offset++;ws();
   if(source[offset]===close){offset++;return;}
   for(;;) {
    ws();
    if(isObj) {
     if(source[offset]!=='"')invalid();
     const key=readString();
     if(keys!.has(key))invalid();
     keys!.add(key);
     ws();
     if(source[offset++]!==':')invalid();
    }
    readValue(depth+1);
    ws();
    const next=source[offset++];
    if(next===close)return;
    if(next!==',')invalid();
   }
  }
  if(ch==='"'){readString();return;}
  for(const lit of ['true','false','null']){if(source.startsWith(lit,offset)){offset+=lit.length;return;}}
  numRe.lastIndex=offset;
  const m=numRe.exec(source);
  if(!m)invalid();
  offset=numRe.lastIndex;
 };
 readValue(0);ws();
 if(offset!==source.length)invalid();
 return JSON.parse(source);
}
const typedArrayProto=Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag=Object.getOwnPropertyDescriptor(typedArrayProto,Symbol.toStringTag)?.get;
const typedArrayByteLength=Object.getOwnPropertyDescriptor(typedArrayProto,'byteLength')?.get;
function isUint8Array(value:unknown):value is Uint8Array{return typedArrayTag?.call(value)==='Uint8Array';}
async function body(request:Request):Promise<Record<string,unknown>> {
 const reader=request.body?.getReader();requireCondition(reader,'INVALID_ECONOMY_READ_REQUEST');
 const chunks:Uint8Array[]=[];let length=0;
 try {
  while(true) {
   const item=await reader.read();if(item.done)break;
   const value=item.value;
   if(!isUint8Array(value)){void reader.cancel().catch(()=>{});throw new Error('INVALID_ECONOMY_READ_REQUEST');}
   const chunkLength=typedArrayByteLength?.call(value);
   // The cap bounds bytes, not chunk count: an empty chunk never advances
   // length, so a stream yielding only empty chunks would be read and
   // retained in chunks forever without reaching the cap or the end.
   if(typeof chunkLength!=='number'||!Number.isSafeInteger(chunkLength)||chunkLength===0||length+chunkLength>8192){void reader.cancel().catch(()=>{});throw new Error('INVALID_ECONOMY_READ_REQUEST');}
   let chunk:Uint8Array;
   try {
    chunk=new Uint8Array(chunkLength);
    chunk.set(value);
   } catch {
    void reader.cancel().catch(()=>{});throw new Error('INVALID_ECONOMY_READ_REQUEST');
   }
   length+=chunkLength;
   chunks.push(chunk);
  }
 }finally{reader.releaseLock();}
 return parseStrictJson(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))) as Record<string,unknown>;
}

/**
 * Internal host adapter only: place behind the existing authenticated economy routes and pass
 * stored bindings/plans from their ledger. This service does not authenticate a browser caller.
 * It reuses a supplied connection and exposes only read observations, with no transport URL,
 * provider activation, signing, execution, custody, grants or routing capability.
 */
export function createEconomyReadOnlyService(connection:EconomyReadOnlyConnection,genesisByNetwork:Readonly<Partial<Record<Network,string>>>):EconomyReadOnlyService {
 const rpc=createEconomyRpcAdapter(connection as Connection),resolver=createEconomyStateResolver(connection,genesisByNetwork);
 return {
  async fetch(request:Request):Promise<Response> {
   if(!request||typeof request!=='object'||typeof request.url!=='string')return failure(404,'NOT_FOUND');
   let parsedUrl:URL;
   try {parsedUrl=new URL(request.url);}catch{return failure(404,'NOT_FOUND');}
   const path=parsedUrl.pathname;
   if(request.method!=='POST'||!paths.has(path))return failure(404,'NOT_FOUND');
   if(parsedUrl.search!==''||request.url.includes('?'))return failure(422,'INVALID_ECONOMY_READ_REQUEST');
   let inputSignature:string|undefined,inputBinding:EconomyBinding|undefined;
   try {
    const input=await body(request);
    if(path==='/economy/genesis')onlyFields(input,[],'INVALID_ECONOMY_READ_REQUEST');
    else if(path==='/economy/state') {onlyFields(input,['binding'],'INVALID_ECONOMY_READ_REQUEST');inputBinding=binding(input.binding);}
    else {onlyFields(input,['signature'],'INVALID_ECONOMY_READ_REQUEST');inputSignature=signature(input.signature);}
   }catch{return failure(422,'INVALID_ECONOMY_READ_REQUEST');}
   try {
    const data=path==='/economy/genesis'?await rpc.getGenesisHash()
     :path==='/economy/signature-status'?await rpc.getSignatureStatus(inputSignature!)
     :path==='/economy/transaction'?await rpc.getFeeTransaction(inputSignature!)
     :await resolver.getEconomyChainState(inputBinding!);
    return Response.json({data},noStoreHeaders);
   }catch{return failure(503,'ECONOMY_RPC_READ_UNAVAILABLE');}
  }
 };
}
