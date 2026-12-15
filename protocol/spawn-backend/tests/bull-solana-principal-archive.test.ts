import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { readBullSolanaHistoricalPrincipalPair, type BullSolanaArchiveRpc, type BullSolanaPrincipalPins } from "../src/external-work/bull-solana-archive";
import { bullHireChains } from "../src/external-work/bull-hire";

// All transactions and archival endpoints below are synthetic. The tests
// exercise binary SPL instruction decoding and raw archived metadata, not
// a deployed Bull program, actual USDC, or endpoint independence.
const key=(n:number)=>bs58.encode(new Uint8Array(32).fill(n));
const sig=(n:number)=>bs58.encode(new Uint8Array(64).fill(n));
const program=bullHireChains.solana.agreement,mint=bullHireChains.solana.token;
const token="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const payer=key(1),agreement=key(2),source=key(3),vault=key(4),destination=key(5),recipient=key(6);
const original=sig(1),terminal=sig(2),amount=25_000_000n;
const input={agreement_account:agreement,original_signature:original,candidate_signature:terminal,
  payer_token_account:source,payer_owner:payer,escrow_token_account:vault,escrow_owner:agreement,
  recipient_token_account:destination,recipient_owner:recipient,amount_micro:String(amount)};
function transferData(checked:boolean,value=amount){
  const b=Buffer.alloc(checked?10:9);b[0]=checked?12:3;b.writeBigUInt64LE(value,1);if(checked)b[9]=6;
  return bs58.encode(b);
}
function fixture(closed=false,sameSlot=false){
  function transaction(funding:boolean){
    const staticKeys=funding?[payer,agreement,source,vault,destination,mint,token,program,recipient]:
      [payer,agreement,source,mint,token,program,recipient];
    const loaded=funding?[]:[vault,destination],keys=[...staticKeys,...loaded];
    const at=(k:string)=>keys.indexOf(k);
    const from=funding?source:vault,to=funding?vault:destination,owner=funding?payer:agreement;
    const balance=(account:string,ownerKey:string,value:bigint)=>({
      accountIndex:at(account),mint,owner:ownerKey,programId:token,uiTokenAmount:{amount:String(value),decimals:6,uiAmount:null,uiAmountString:"unused"},
    });
    const pre= funding?[balance(source,payer,amount+10n),balance(vault,agreement,0n)]:
      [balance(vault,agreement,amount),balance(destination,recipient,11n)];
    const post=funding?[balance(source,payer,10n),balance(vault,agreement,amount)]:
      [...(closed?[]:[balance(vault,agreement,0n)]),balance(destination,recipient,amount+11n)];
    const beforeLamports=keys.map(()=>2039280),afterLamports=[...beforeLamports];
    if(!funding&&closed)afterLamports[at(vault)]=0;
    const inner=[{programIdIndex:at(token),accounts:funding?[at(from),at(mint),at(to),at(owner)]:[at(from),at(to),at(owner)],data:transferData(funding),stackHeight:2}];
    if(!funding&&closed)inner.push({programIdIndex:at(token),accounts:[at(vault),at(payer),at(agreement)],data:bs58.encode(Uint8Array.of(9)),stackHeight:2});
    return {slot:funding||sameSlot?100:110,version:funding?"legacy":0,transaction:{
      signatures:[funding?original:terminal],message:{
        accountKeys:staticKeys,recentBlockhash:key(7),header:{numRequiredSignatures:1,numReadonlySignedAccounts:0,numReadonlyUnsignedAccounts:4},
        instructions:[{programIdIndex:at(program),accounts:[...new Set([at(agreement),at(from),at(to),at(owner),at(mint),at(token),at(payer)])],data:"3"}],
        ...(funding?{}:{addressTableLookups:[{accountKey:key(8),writableIndexes:[0,1],readonlyIndexes:[]}]}),
      }},
      meta:{err:null,loadedAddresses:{writable:loaded,readonly:[]},preTokenBalances:pre,postTokenBalances:post,
        preBalances:beforeLamports,postBalances:afterLamports,innerInstructions:[{index:0,instructions:inner}]},
    };
  }
  const funding=transaction(true),later=transaction(false);
  const blocks:Partial<Record<number,{blockhash:string;signatures:string[]}>>={
    100:{blockhash:key(9),signatures:sameSlot?[original,terminal]:[original]},
    ...(sameSlot?{}:{110:{blockhash:key(10),signatures:[terminal]}}),
  };
  const rpc:BullSolanaArchiveRpc=async(method,params)=>{
    if(method==="getGenesisHash")return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    if(method==="getSlot")return 120;
    if(method==="getTransaction")return structuredClone(params[0]===original?funding:later);
    if(method==="getBlock")return structuredClone(blocks[Number(params[0])]??null);
    throw Error("Unexpected "+method);
  };
  return {funding,later,blocks,rpc};
}
async function read(p:BullSolanaPrincipalPins,a:BullSolanaArchiveRpc,b:BullSolanaArchiveRpc){
  return await readBullSolanaHistoricalPrincipalPair(p,a,b);
}
describe("Bull Solana archived principal movement candidates",()=>{
  it.each([[false,false],[true,false],[true,true]] as const)("reconstructs exact original and later SPL movements, closed=%s sameSlot=%s",async(closed,sameSlot)=>{
    const a=fixture(closed,sameSlot),b=fixture(closed,sameSlot);
    const proof=await read(input,a.rpc,b.rpc);
    expect(proof).toMatchObject({kind:"historical_spl_principal_movement_candidate",agreement_account:agreement,program,
      original:{signature:original,movement:{source_token_account:source,destination_token_account:vault,amount_micro:String(amount),source_closed:false}},
      candidate:{signature:terminal,transaction_index:sameSlot?1:0,movement:{source_token_account:vault,destination_token_account:destination,amount_micro:String(amount),source_closed:closed}},
      independent_rpc_administration_verified:false,program_semantics_verified:false,account_lifetime_verified:false,
      funding_verified:false,settlement_verified:false,authorized_to_spend:false,authorized_to_serve:false,replacement_authorized:false});
    const restart=await read(input,fixture(closed,sameSlot).rpc,fixture(closed,sameSlot).rpc);
    expect(restart).toEqual(proof);
  });
  it.each(["missing pre balances","missing inner","missing owner","missing program id","missing post source","pruned transaction"] as const)("holds incomplete %s evidence",async(fault)=>{
    const a=fixture(),b=fixture();
    const rpc:BullSolanaArchiveRpc=async(m,p)=>{
      const v=await a.rpc(m,p) as any;
      if(m==="getTransaction"&&p[0]===terminal){
        if(fault==="missing pre balances")delete v.meta.preTokenBalances;
        if(fault==="missing inner")v.meta.innerInstructions=null;
        if(fault==="missing owner")delete v.meta.preTokenBalances[0].owner;
        if(fault==="missing program id")delete v.meta.preTokenBalances[0].programId;
        if(fault==="missing post source")v.meta.postTokenBalances.shift();
        if(fault==="pruned transaction")return null;
      }
      return v;
    };
    expect(await read(input,rpc,b.rpc)).toBeNull();
  });
  it.each(["wrong mint","wrong owner","wrong token program","wrong decimals","wrong delta","wrong amount","wrong stack","wrong invocation","duplicate balance","extra transfer","close before transfer","close wrong owner","nonzero closed lamports","wrong historical block"] as const)("refuses substituted or ambiguous %s",async(fault)=>{
    const closed=fault.startsWith("close")||fault==="nonzero closed lamports";
    const a=fixture(closed),b=fixture(closed);
    const rpc:BullSolanaArchiveRpc=async(m,p)=>{
      const v=await a.rpc(m,p) as any;
      if(m==="getTransaction"&&p[0]===terminal){
        const meta=v.meta,inner=meta.innerInstructions[0].instructions;
        if(fault==="wrong mint")meta.preTokenBalances[0].mint=key(11);
        if(fault==="wrong owner")meta.preTokenBalances[0].owner=key(11);
        if(fault==="wrong token program")meta.preTokenBalances[0].programId=key(11);
        if(fault==="wrong decimals")meta.preTokenBalances[0].uiTokenAmount.decimals=9;
        if(fault==="wrong delta")meta.postTokenBalances[0].uiTokenAmount.amount="1";
        if(fault==="wrong amount")inner[0].data=transferData(false,amount-1n);
        if(fault==="wrong stack")inner[0].stackHeight=3;
        if(fault==="wrong invocation")meta.innerInstructions[0].index=1;
        if(fault==="duplicate balance")meta.preTokenBalances.push(meta.preTokenBalances[0]);
        if(fault==="extra transfer")inner.push(structuredClone(inner[0]));
        if(fault==="close before transfer")inner.reverse();
        if(fault==="close wrong owner")inner[1].accounts[2]=0;
        if(fault==="nonzero closed lamports")meta.postBalances[7]=1;
      }
      if(m==="getBlock"&&p[0]===110&&fault==="wrong historical block")v.blockhash=key(12);
      return v;
    };
    await expect(read(input,rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
  it.each(["abc","1.25","18446744073709551616"])("refuses a malformed or out-of-u64 amount_micro %s as a typed mismatch, not a raw BigInt SyntaxError",async(amount_micro)=>{
    const a=fixture(),b=fixture();
    await expect(read({...input,amount_micro},a.rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
  it("refuses one RPC function masquerading as two independent observations",async()=>{
    const a=fixture();
    await expect(read(input,a.rpc,a.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
  it("rejects a different same-delta starting balance on the second source",async()=>{
    const a=fixture(),b=fixture();
    b.later.meta.preTokenBalances[1].uiTokenAmount.amount="21";
    b.later.meta.postTokenBalances[1].uiTokenAmount.amount=String(amount+21n);
    await expect(read(input,a.rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
  it("rechecks the exact token evidence, not just block membership",async()=>{
    const a=fixture(),b=fixture();let reads=0;
    const rpc:BullSolanaArchiveRpc=async(m,p)=>{
      const v=await a.rpc(m,p) as any;
      if(m==="getTransaction"&&p[0]===terminal&&++reads>1){
        v.meta.preTokenBalances[1].uiTokenAmount.amount="21";
        v.meta.postTokenBalances[1].uiTokenAmount.amount=String(amount+21n);
      }
      return v;
    };
    await expect(read(input,rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
});
