import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import { observeBullSolanaDeployment, type BullSolanaArchiveRpc } from "../src/external-work/bull-solana-archive";
import { bullHireChains } from "../src/external-work/bull-hire";

// Synthetic account snapshots; not actual deployment bytes or asset evidence.
// Canonical loader PDA for the fixed Bull program, independently derived
// from SHA-256 + Ed25519 decompression (bump 246).
const program=bullHireChains.solana.agreement,mint=bullHireChains.solana.token;
const loader="BPFLoaderUpgradeab1e11111111111111111111111";
const programData="9XfVqLDDatjBESgfbT4jakaQZYU8gXgEBhp6rxZ5JdUN";
const spl="TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const genesis="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const key=(n:number)=>bs58.encode(new Uint8Array(32).fill(n));
function encode(b:Buffer){return [b.toString("base64"),"base64"];}
function fixture(root=120,immutable=false,catchUp=true){
  const programBytes=Buffer.alloc(36);programBytes.writeUInt32LE(2);programBytes.set(bs58.decode(programData),4);
  const data=Buffer.alloc(45+128);data.writeUInt32LE(3);data.writeBigUInt64LE(100n,4);
  data[12]=immutable?0:1;data.set(bs58.decode(key(7)),13); // ignored when None
  data.set([0x7f,0x45,0x4c,0x46,2,1,1],45);data[120]=0x32;
  const mintBytes=Buffer.alloc(82);mintBytes.writeUInt32LE(1);mintBytes.set(bs58.decode(key(8)),4);
  mintBytes.writeBigUInt64LE(25000000n,36);mintBytes[44]=6;mintBytes[45]=1;
  mintBytes.writeUInt32LE(1,46);mintBytes.set(bs58.decode(key(9)),50);
  const account=(owner:string,executable:boolean,b:Buffer)=>({owner,executable,lamports:2039280,space:b.length,data:encode(b)});
  const values=[account(loader,true,programBytes),account(loader,false,data),account(spl,false,mintBytes)];
  const requests:[string,readonly unknown[]][]=[];
  let rootReads=0;
  const blocks:Record<number,string>={100:key(10),120:key(11),121:key(12),122:key(13)};
  const rpc:BullSolanaArchiveRpc=async(method,params)=>{
    requests.push([method,params]);
    if(method==="getGenesisHash")return genesis;
    if(method==="getSlot"){expect(params).toEqual([{commitment:"finalized"}]);
      // Two account snapshots at the respective roots, followed by the
      // canonical cross-source anchor check once both roots have caught up.
      return ++rootReads>4&&catchUp?122:root;
    }
    if(method==="getMultipleAccounts"){
      expect(params[0]).toEqual([program,programData,mint]);
      expect(params[1]).toMatchObject({commitment:"finalized",encoding:"base64",minContextSlot:root});
      return {context:{slot:root},value:structuredClone(values)};
    }
    if(method==="getBlock"){
      expect(params[1]).toMatchObject({commitment:"finalized",transactionDetails:"none",rewards:false});
      return blocks[Number(params[0])]?{blockhash:blocks[Number(params[0])]}:null;
    }
    throw Error("unexpected "+method);
  };
  return {rpc,requests,values,blocks,programBytes,data,mintBytes};
}
async function observe(a:BullSolanaArchiveRpc,b:BullSolanaArchiveRpc,replay?:unknown){
  return await observeBullSolanaDeployment(a,b,replay);
}
describe("Bull Solana loader and mint deployment fingerprint",()=>{
  it.each([false,true])("checks raw loader accounts and SPL mint, immutable=%s",async immutable=>{
    const a=fixture(120,immutable),b=fixture(121,immutable);
    const seen=await observe(a.rpc,b.rpc);
    if(!seen)throw Error("expected a fully anchored snapshot");
    expect(seen).toMatchObject({kind:"solana_deployment_observation",chain:"solana",genesis_hash:genesis,
      deployment:{program,programdata:programData,loader,last_deployed_slot:100,upgrade_authority:immutable?null:key(7),program_allocation_bytes:128},
      mint:{address:mint,token_program:spl,decimals:6,initialized:true,mint_authority:key(8),freeze_authority:key(9)},
      matching_archive_observations:true,independent_rpc_administration_verified:false,
      program_semantics_verified:false,historical_program_version_verified:false,asset_qualified:false,
      funding_verified:false,settlement_verified:false,authorized_to_spend:false,authorized_to_serve:false,replacement_authorized:false});
    expect(seen.deployment.program_allocation_sha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(seen.fingerprint_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(seen.observations.map((o:any)=>o.context_slot)).toEqual([120,121]);
    expect(a.requests.filter(([m])=>m==="getMultipleAccounts")).toHaveLength(2);
    expect(b.requests.filter(([m])=>m==="getMultipleAccounts")).toHaveLength(2);
  });
  it.each(["pruned block","missing program","missing programdata","missing mint","missing batch"] as const)("holds unavailable %s",async fault=>{
    const a=fixture(),b=fixture();
    const rpc:BullSolanaArchiveRpc=async(m,p)=>{
      const v=await a.rpc(m,p) as any;
      if(m==="getBlock"&&fault==="pruned block")return null;
      if(m==="getMultipleAccounts"){
        if(fault==="missing batch")return null;
        const i=["missing program","missing programdata","missing mint"].indexOf(fault);
        if(i>=0)v.value[i]=null;
      }
      return v;
    };
    expect(await observe(rpc,b.rpc)).toBeNull();
  });
  it.each(["genesis","loader","nonexecutable","program pointer","program tag","data tag","data executable","future deploy","same-slot deployment","invalid authority option","bad ELF","data length","bad base64","mint owner","mint decimals","uninitialized mint","mint authority tag","mint length","stale context","extra account","block drift","root rollback"] as const)("refuses inconsistent %s",async fault=>{
    const a=fixture(),b=fixture();let reads=0,roots=0;
    const rpc:BullSolanaArchiveRpc=async(m,p)=>{
      const v=await a.rpc(m,p) as any;
      if(m==="getGenesisHash"&&fault==="genesis")return key(5);
      if(m==="getSlot"&&fault==="root rollback"&&++roots>1)return 119;
      if(m==="getBlock"&&fault==="block drift"&&p[0]===120&&++reads>1)return {blockhash:key(14)};
      if(m==="getMultipleAccounts"){
        const [prog,pd,t]=v.value;
        const mutate=(acct:any,fn:(buf:Buffer)=>void)=>{const buf=Buffer.from(acct.data[0],"base64");fn(buf);acct.data=encode(buf);};
        if(fault==="loader")prog.owner=spl;
        if(fault==="nonexecutable")prog.executable=false;
        if(fault==="program pointer")mutate(prog,buf=>buf.set(bs58.decode(key(4)),4));
        if(fault==="program tag")mutate(prog,buf=>buf.writeUInt32LE(3));
        if(fault==="data tag")mutate(pd,buf=>buf.writeUInt32LE(2));
        if(fault==="data executable")pd.executable=true;
        if(fault==="future deploy")mutate(pd,buf=>buf.writeBigUInt64LE(121n,4));
        if(fault==="same-slot deployment")mutate(pd,buf=>buf.writeBigUInt64LE(120n,4));
        if(fault==="invalid authority option")mutate(pd,buf=>{buf[12]=2;});
        if(fault==="bad ELF")mutate(pd,buf=>{buf[45]=0;});
        if(fault==="data length")pd.space++;
        if(fault==="bad base64")pd.data[0]+="!";
        if(fault==="mint owner")t.owner=loader;
        if(fault==="mint decimals")mutate(t,buf=>{buf[44]=9;});
        if(fault==="uninitialized mint")mutate(t,buf=>{buf[45]=0;});
        if(fault==="mint authority tag")mutate(t,buf=>buf.writeUInt32LE(2));
        if(fault==="mint length"){t.data=encode(Buffer.alloc(81));t.space=81;}
        if(fault==="stale context")v.context.slot=119;
        if(fault==="extra account")v.value.push(t);
      }
      return v;
    };
    await expect(observe(rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_DEPLOYMENT_EVIDENCE_MISMATCH"});
  });
  it.each(["code","authority","mint authority"] as const)("refuses independent snapshot disagreement in %s",async fault=>{
    const a=fixture(),b=fixture();
    if(fault==="code") { b.data[120]^=1;b.values[1].data=encode(b.data); }
    if(fault==="authority"){b.data.set(bs58.decode(key(13)),13);b.values[1].data=encode(b.data);}
    if(fault==="mint authority"){b.mintBytes.set(bs58.decode(key(13)),4);b.values[2].data=encode(b.mintBytes);}
    await expect(observe(a.rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_DEPLOYMENT_EVIDENCE_MISMATCH"});
  });
  it("allows only the stable mint profile to agree, not an invented fixed supply",async()=>{
    const a=fixture(),b=fixture(121);
    b.mintBytes.writeBigUInt64LE(25000001n,36);b.values[2].data=encode(b.mintBytes);
    expect(await observe(a.rpc,b.rpc)).toMatchObject({asset_qualified:false,mint:{decimals:6},matching_archive_observations:true});
  });
  it("holds when a reader remains behind the other reader’s finalized context",async()=>{
    const a=fixture(120,false,false),b=fixture(121);
    expect(await observe(a.rpc,b.rpc)).toBeNull();
  });
  it("rejects a same-function second observation before RPC",async()=>{
    const a=fixture();
    await expect(observe(a.rpc,a.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_DEPLOYMENT_EVIDENCE_MISMATCH"});
    expect(a.requests).toEqual([]);
  });
  it("rejects code drift on reread even when canonical block is unchanged",async()=>{
    const a=fixture(),b=fixture();let reads=0;
    const rpc:BullSolanaArchiveRpc=async(m,p)=>{
      const v=await a.rpc(m,p) as any;
      if(m==="getMultipleAccounts"&&++reads>1){const b=Buffer.from(v.value[1].data[0],"base64");b[120]^=1;v.value[1].data=encode(b);}
      return v;
    };
    await expect(observe(rpc,b.rpc)).rejects.toMatchObject({code:"BULL_SOLANA_DEPLOYMENT_EVIDENCE_MISMATCH"});
  });
  it("rechecks retained deployment fingerprint, not just the address",async()=>{
    const a=fixture(),b=fixture();
    const first=await observe(a.rpc,b.rpc);
    if(!first)throw Error("expected original fingerprint");
    const retained={fingerprint_digest:first.fingerprint_digest,last_deployed_slot:100};
    const recovered=await observe(fixture(121).rpc,fixture(122).rpc,retained);
    expect(recovered?.fingerprint_digest).toBe(first.fingerprint_digest);
    await expect(observe(fixture().rpc,fixture().rpc,{...retained,fingerprint_digest:hash("different deployment")}))
      .rejects.toMatchObject({code:"BULL_SOLANA_DEPLOYMENT_EVIDENCE_MISMATCH"});
  });
  it("normalizes RPC errors without echoing source credentials",async()=>{
    const b=fixture();
    await expect(observe(async()=>{throw Error("secret endpoint");},b.rpc))
      .rejects.toMatchObject({code:"BULL_SOLANA_DEPLOYMENT_UNAVAILABLE",retryable:true});
  });
});
