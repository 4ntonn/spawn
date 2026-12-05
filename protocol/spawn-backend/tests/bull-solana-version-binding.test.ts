import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import * as archive from "../src/external-work/bull-solana-archive";
import type { BullSolanaArchiveRpc } from "../src/external-work/bull-solana-archive";
import { hash } from "../src/common";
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

// Compose the existing principal fixture with independent raw loader/mint
// account snapshots and an actual binary-format loader instruction fixture.
// The underlying account and transaction data are synthetic throughout.
const loader="BPFLoaderUpgradeab1e11111111111111111111111";
const programdata="9XfVqLDDatjBESgfbT4jakaQZYU8gXgEBhp6rxZ5JdUN";
const rent="SysvarRent111111111111111111111111111111111";
const clock="SysvarC1ock11111111111111111111111111111111";
const system="11111111111111111111111111111111";
const deploymentSig=sig(9);
const encode=(b:Buffer)=>[b.toString("base64"),"base64"];
function versionFixture(deployed=80,mode:"upgrade"|"deploy"="upgrade",closed=true,sameSlot=false){
  const principal=fixture(closed,sameSlot);
  const pointer=Buffer.alloc(36);pointer.writeUInt32LE(2);pointer.set(bs58.decode(programdata),4);
  const data=Buffer.alloc(45+128);data.writeUInt32LE(3);data.writeBigUInt64LE(BigInt(deployed),4);data[12]=1;data.set(bs58.decode(payer),13);
  data.set([0x7f,0x45,0x4c,0x46,2,1,1],45);data[120]=32;
  const mintData=Buffer.alloc(82);mintData.writeUInt32LE(1);mintData.set(bs58.decode(key(20)),4);
  mintData.writeBigUInt64LE(amount,36);mintData[44]=6;mintData[45]=1;
  const acct=(owner:string,executable:boolean,b:Buffer)=>({owner,executable,lamports:2039280,space:b.length,data:encode(b)});
  const values=[acct(loader,true,pointer),acct(loader,false,data),acct(token,false,mintData)];
  const upgradeKeys=[payer,programdata,program,key(22),key(23),rent,clock,loader];
  const deployKeys=[payer,program,programdata,key(22),rent,clock,system,loader];
  const ix=Buffer.alloc(mode==="deploy"?12:4);ix.writeUInt32LE(mode==="deploy"?2:3);
  if(mode==="deploy")ix.writeBigUInt64LE(128n,4);
  const create=Buffer.alloc(52);create.writeBigUInt64LE(2039280n,4);create.writeBigUInt64LE(36n,12);create.set(bs58.decode(loader),20);
  const instructions=mode==="deploy"?
    [{programIdIndex:6,accounts:[0,1],data:bs58.encode(create)},
     {programIdIndex:7,accounts:[0,2,1,3,4,5,6,0],data:bs58.encode(ix)}]:
    [{programIdIndex:7,accounts:[1,2,3,4,5,6,0],data:bs58.encode(ix)}];
  const tx={slot:deployed,version:"legacy",transaction:{
    signatures:mode==="deploy"?[deploymentSig,sig(8)]:[deploymentSig],
    message:{accountKeys:mode==="deploy"?deployKeys:upgradeKeys,recentBlockhash:key(7),
      header:{numRequiredSignatures:mode==="deploy"?2:1,numReadonlySignedAccounts:0,numReadonlyUnsignedAccounts:mode==="deploy"?4:3},instructions}},
    meta:{err:null as unknown,loadedAddresses:{writable:[],readonly:[]}},
  };
  const blocks={...principal.blocks};
  if(blocks[deployed])blocks[deployed]={...blocks[deployed]!,signatures:[deploymentSig,...blocks[deployed]!.signatures]};
  else blocks[deployed]={blockhash:key(24),signatures:[deploymentSig]};
  blocks[120]={blockhash:key(25),signatures:[]};
  const rpc:BullSolanaArchiveRpc=async(m,p)=>{
    if(m==="getMultipleAccounts"){
      expect(p[0]).toEqual([program,programdata,mint]);
      return {context:{slot:120},value:structuredClone(values)};
    }
    if(m==="getBlock")return structuredClone(blocks[Number(p[0])]??null);
    if(m==="getTransaction"&&p[0]===deploymentSig)return structuredClone(tx);
    return principal.rpc(m,p);
  };
  return {rpc,tx,values,blocks,principal,data};
}
type VersionFixture=ReturnType<typeof versionFixture>;
async function pins(a:VersionFixture,b:VersionFixture){
  const observed=await archive.observeBullSolanaDeployment(a.rpc,b.rpc);
  if(!observed)throw Error("fixture must have a deployment observation");
  return {principal:input,deployment_signature:deploymentSig,
    expected_deployment:{fingerprint_digest:observed.fingerprint_digest,last_deployed_slot:observed.deployment.last_deployed_slot}};
}
async function read(value:archive.BullSolanaDeploymentBoundPins,a:BullSolanaArchiveRpc,b:BullSolanaArchiveRpc){
  return await archive.readBullSolanaDeploymentBoundPrincipalPair(value,a,b);
}
describe("composed Solana deployment-bound principal candidates",()=>{
  it.each(["upgrade","deploy"] as const)("binds actual archive verifier paths to the exact latest %s instruction fixture",async mode=>{
    const a=versionFixture(80,mode),b=versionFixture(80,mode),p=await pins(a,b);
    const proof=await read(p,a.rpc,b.rpc);
    if(!proof)throw Error("expected composed proof candidate");
    expect(proof).toMatchObject({
      kind:"deployment_bound_spl_principal_candidate",chain:"solana",agreement_account:agreement,
      deployment_fingerprint_digest:p.expected_deployment.fingerprint_digest,
      loader:{kind:mode,signature:deploymentSig,slot:80,block_hash:key(24),authority:payer,program,programdata},
      reported_effective_from_slot:81,reported_deployment_interval_matches:true,
      principal:{original:{signature:original,slot:100,movement:{amount_micro:String(amount)}},
        candidate:{signature:terminal,slot:110,movement:{amount_micro:String(amount),source_closed:true}}},
      historical_program_version_verified:false,program_semantics_verified:false,account_lifetime_verified:false,
      independent_rpc_administration_verified:false,asset_qualified:false,funding_verified:false,
      settlement_verified:false,authorized_to_spend:false,authorized_to_serve:false,replacement_authorized:false,
    });
    expect(proof.evidence_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    const freshA=versionFixture(80,mode),freshB=versionFixture(80,mode);
    const recovered=await read({...p,retained_evidence_digest:proof.evidence_digest},freshA.rpc,freshB.rpc);
    expect(recovered?.evidence_digest).toBe(proof.evidence_digest);
    await expect(read({...p,retained_evidence_digest:hash("wrong original")},freshA.rpc,freshB.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
  it("retains the exact same-slot original and later candidate order",async()=>{
    const a=versionFixture(80,"upgrade",true,true),b=versionFixture(80,"upgrade",true,true);
    const p=await pins(a,b);
    expect(await read(p,a.rpc,b.rpc)).toMatchObject({principal:{original:{slot:100,transaction_index:0},candidate:{slot:100,transaction_index:1}}});
  });
  it.each([100,105,110,115])("holds an original outside the reported current version interval at deployment slot %s",async deployed=>{
    const a=versionFixture(deployed),b=versionFixture(deployed),p=await pins(a,b);
    expect(await read(p,a.rpc,b.rpc)).toBeNull();
  });
  it.each(["missing transaction","missing block","unsupported wire shape"] as const)("holds incomplete or unsupported loader evidence: %s",async fault=>{
    const a=versionFixture(),b=versionFixture(),p=await pins(a,b);
    const rpc:BullSolanaArchiveRpc=async(m,v)=>{
      if(fault==="missing transaction"&&m==="getTransaction"&&v[0]===deploymentSig)return null;
      if(fault==="missing block"&&m==="getBlock"&&v[0]===80&&((v[1] as any).transactionDetails==="signatures"))return null;
      const result=await a.rpc(m,v) as any;
      if(fault==="unsupported wire shape"&&m==="getTransaction"&&v[0]===deploymentSig)result.transaction.message.instructions[0].data=bs58.encode(Uint8Array.of(3,0,0,0,1));
      return result;
    };
    expect(await read(p,rpc,b.rpc)).toBeNull();
  });
  it.each(["failed","slot","program","programdata","authority","readonly program","wrong sysvar","ambiguous","block membership","source disagreement"] as const)("rejects incompatible loader evidence: %s",async fault=>{
    const a=versionFixture(),b=versionFixture(),p=await pins(a,b);
    const rpc:BullSolanaArchiveRpc=async(m,v)=>{
      const result=await a.rpc(m,v) as any;
      if(m==="getTransaction"&&v[0]===deploymentSig){
        const msg=result.transaction.message,ix=msg.instructions[0];
        if(fault==="failed")result.meta.err={InstructionError:[0,"Custom"]};
        if(fault==="slot")result.slot=81;
        if(fault==="program")msg.accountKeys[2]=key(26);
        if(fault==="programdata")msg.accountKeys[1]=key(26);
        if(fault==="authority")ix.accounts[6]=3;
        if(fault==="readonly program")msg.header.numReadonlyUnsignedAccounts=6;
        if(fault==="wrong sysvar")msg.accountKeys[5]=key(26);
        if(fault==="ambiguous")msg.instructions.push(structuredClone(ix));
        if(fault==="source disagreement")msg.accountKeys[3]=key(26);
      }
      if(m==="getBlock"&&v[0]===80&&(v[1] as any).transactionDetails==="signatures"&&fault==="block membership")result.signatures=[sig(7)];
      return result;
    };
    await expect(read(p,rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
  it("refuses a substituted deploy CreateAccount owner",async()=>{
    const a=versionFixture(80,"deploy"),b=versionFixture(80,"deploy"),p=await pins(a,b);
    const original=a.tx.transaction.message.instructions[0];
    const data=bs58.decode(original.data);data.set(bs58.decode(system),20);original.data=bs58.encode(data);
    await expect(read(p,a.rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
  it("rejects a changed deployment fingerprint after principal read",async()=>{
    const a=versionFixture(),b=versionFixture(),p=await pins(a,b);
    let changed=false;
    const rpc:BullSolanaArchiveRpc=async(m,v)=>{
      const result=await a.rpc(m,v);
      // Model one persistent upgrade observation, not a reversible XOR
      // on each of the verifier’s repeated original transaction reads.
      if(!changed&&m==="getTransaction"&&v[0]===original){changed=true;a.data[120]^=1;a.values[1].data=encode(a.data);}
      return result;
    };
    await expect(read(p,rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_DEPLOYMENT_EVIDENCE_MISMATCH"});
    expect(changed).toBe(true);
  });
  it("rejects a substituted retained fingerprint before trusting transaction evidence",async()=>{
    const a=versionFixture(),b=versionFixture(),p=await pins(a,b);
    await expect(read({...p,expected_deployment:{...p.expected_deployment,fingerprint_digest:hash("other program version")}},a.rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_DEPLOYMENT_EVIDENCE_MISMATCH"});
  });
  it("refuses a deployment transaction identity equal to the original before RPC",async()=>{
    const a=versionFixture(),b=versionFixture(),p=await pins(a,b);
    await expect(read({...p,deployment_signature:original},a.rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_ARCHIVE_EVIDENCE_MISMATCH"});
  });
});
