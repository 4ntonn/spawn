import { describe,expect,it } from "vitest";
import { Interface } from "ethers/abi";
import { hash } from "../src/common";
import { BullX402NonceJournal,type BullX402Offer } from "../src/external-work/bull-x402-nonce";
import { observeBullX402Lock,discoverBullX402Terminal,reconcileBullX402Disposition,type BullX402ApprovedLockPin } from "../src/external-work/bull-x402-lock";
import { bullHireChains } from "../src/external-work/bull-hire";
import type { BullBaseRpc } from "../src/external-work/bull-base-funding";
import { TestSql } from "./sql";

// Retained read-only /api/x402/prepare probe (2026-12-04), synthetic participants.
// Public unsigned plan returned the hash and absolute times below. No wallet
// signature or transaction was sent. RPC receipt/state in this test is
// SYNTHETIC, not evidence that this agreement was created on Base.
const n="s3_x402_qualification_01", termsHash="0x2f492287b98d258ca24f5df711c8f96e27ac737c66b0c2634fff4369557cc5b5";
const end=1796391981,expiry=1796564782,start=end-3600;
const creation = new Interface(["function createAgreement(tuple(address payee,address asset,uint256 amount,uint64 expiry,bytes32 termsHash,tuple(uint8 kind,address target,bytes data,uint256 value)[] conditions) p,tuple(uint256 feeWei,uint64 expiry,bytes sig) q) payable returns(uint256)"]);
const base=bullHireChains.base,addr=(s:string)=>"0x"+s.repeat(40),d=(s:string)=>"0x"+s.repeat(64);
const payer=addr("1"),payee=addr("2"),arbiter=addr("3"),funding=d("a"),first=d("b"),final=d("c");
const word=(x:string|number|bigint)=>BigInt(x).toString(16).padStart(64,"0");
const words=(...xs:(string|number|bigint)[])=>"0x"+xs.map(word).join("");
const quantity=(n:number)=>"0x"+n.toString(16);
const id="17";
const auth={allows:()=>true};
const created="0x2fb6abb752f03c515bec9dcf9ac7f931bb63cdf1d23d2b1db65811034e38c7d0";
const transfer="0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
function fixture(){
  const sql=new TestSql(),journal=new BullX402NonceJournal(sql,f=>sql.transaction(f),()=>(start+1)*1000);
  const offer:BullX402Offer={
    request_id:"x402",buyer_installation:"buyer",seller_installation:"seller",payer,
    service_revision:hash("service"),request_digest:hash("request"),
    issued_at_seconds:start,expires_at_seconds:start+3600,
    requirements:{scheme:"bull-agreement",network:"eip155:8453",asset:base.token,
      amount:"25000000",payTo:payee,maxTimeoutSeconds:3600,extra:{nonce:n,arbiter,
        windowSeconds:3600,maxWindowSeconds:86400,resource:"sha256:"+"a".repeat(64)}},
  };
  const issued=journal.issue(offer,auth);
  const candidate=journal.reserve({nonce:n,offer_digest:issued.offer_digest,
    candidate:{agreement_id:id,funding_transaction_hash:funding}},auth);
  const pin:BullX402ApprovedLockPin={
    offer_digest:issued.offer_digest,reservation_id:candidate.reservation_id!,
    terms_hash:termsHash,window_ends_at_seconds:end,agreement_expires_at_seconds:expiry,
    minimum_remaining_window_seconds:3500,minimum_refund_delay_seconds:172800,
  };
  const b={hash:first,number:"0x64",timestamp:quantity(start+20),transactions:[funding]};
  const f={hash:final,number:"0x6e",timestamp:quantity(start+40),transactions:[]};
  const log=(address:string,topics:string[],data:string)=>({
    address,topics,data,transactionHash:funding,blockHash:first,removed:false,
  });
  const receipt={transactionHash:funding,blockHash:first,blockNumber:b.number,
    transactionIndex:"0x0",from:payer,to:base.agreement,status:"0x1",
    logs:[log(base.token,[transfer,words(payer),words(base.agreement)],words(25000000)),
      log(base.agreement,[created,words(id),words(payer),words(payee)],words(base.token,25000000,expiry,termsHash))]};
  const makeInput=(kind=5,amount=25000000,quoteTime=start+3600)=>creation.encodeFunctionData("createAgreement",[
    [payee,base.token,amount,expiry,termsHash,[[kind,arbiter,"0x",end]]],
    [123,quoteTime,"0x"+"11".repeat(65)],
  ]);
  const raw={hash:funding,blockHash:first,blockNumber:b.number,transactionIndex:"0x0",
    from:payer,to:base.agreement,value:"0x7b",input:makeInput()};
  // Canonical synthetic calldata/receipt; the placeholder fee signature has
  // not been validated by executing the contract.
  const current={status:1,objected:false},initial={status:1,objected:false};
  const rpc:BullBaseRpc=async(method,p)=>{
    if(method==="eth_chainId")return "0x2105";
    if(method==="eth_getTransactionReceipt"){expect(p).toEqual([funding]);return structuredClone(receipt);}
    if(method==="eth_getTransactionByHash"){expect(p).toEqual([funding]);return structuredClone(raw);}
    if(method==="eth_getBlockByNumber"){
      if(p[0]===b.number)return structuredClone(b);
      if(p[0]==="finalized"||p[0]===f.number)return structuredClone(f);
    }
    if(method==="eth_call"){
      const call=p[0] as {to:string;data:string},anchor=p[1] as {blockHash:string;requireCanonical:boolean};
      expect(call.to).toBe(base.agreement);expect(anchor.requireCanonical).toBe(true);
      expect([first,final]).toContain(anchor.blockHash);
      const s=anchor.blockHash===first?initial:current;
      if(call.data==="0xd5a7420d"+word(id))return words(payer,payee,base.token,25000000,expiry,s.status,termsHash);
      if(call.data==="0x3c5da3e1"+word(id))return words(32,1,32,5,arbiter,128,end,0);
      if(call.data==="0x1845a4af"+word(id)+word(0))return words(s.objected?1:0);
    }
    throw Error("unexpected "+method+" "+JSON.stringify(p));
  };
  const observe=(read: BullBaseRpc=rpc,authority=auth,resolve=()=>pin)=>
    observeBullX402Lock(journal,n,authority,resolve,read);
  return {sql,journal,offer,pin,b,f,receipt,raw,makeInput,initial,current,rpc,observe};
}
describe("Bull x402 original lock and Unless condition observation",()=>{
  it("observes retained principal and reproduces the observed nonce profile without qualifying delivery",async()=>{
    const x=fixture();try{
      const seen=await x.observe();
      expect(seen).toMatchObject({lock:{agreement_id:id,transaction_hash:funding,block_hash:first},
        state:{status:"open",objected:false},principal_lock_observed:true,exact_approved_terms_hash_observed:true,
        nonce_commitment_profile:"bull-x402-prepare-observed-2026-12-04",
        nonce_commitment_hash:termsHash,nonce_commitment_matches_observed_profile:true,
        nonce_commitment_verified:false,funding_verified:false,settlement_verified:false,
        authorized_to_serve:false,authorized_to_spend:false});
      expect(await x.observe()).toEqual(seen);
      expect(seen?.evidence_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    }finally{x.sql.db.close();}
  });
  it("rejects a wrong opaque hash before any RPC, despite a trusted resolver",async()=>{
    const x=fixture();try{
      x.pin.terms_hash=d("f");
      let calls=0;
      await expect(x.observe(async()=>{calls++;throw Error("RPC must not be read");}))
        .rejects.toMatchObject({code:"BULL_X402_LOCK_EVIDENCE_MISMATCH"});
      expect(calls).toBe(0);
      expect(x.journal.read(n,auth)?.candidate?.funding_transaction_hash).toBe(funding);
    }finally{x.sql.db.close();}
  });
  it("preserves objection as objection, not approval",async()=>{
    const x=fixture();try{
      x.current.objected=true;
      expect((await x.observe())?.state).toEqual({status:"open",objected:true});
      x.initial.objected=true;x.current.objected=false;
      await expect(x.observe()).rejects.toThrow();
    }finally{x.sql.db.close();}
  });
  it.each(["released","refunded"] as const)("observes %s state without treating it as terminal transfer proof",async status=>{
    const x=fixture();try{
      x.current.status=status==="released"?2:3;
      x.f.timestamp=quantity(status==="released"?end:expiry+1);
      if(status==="refunded")x.current.objected=true;
      expect(await x.observe()).toMatchObject({state:{status},settlement_verified:false,authorized_to_serve:false});
    }finally{x.sql.db.close();}
  });
  it.each(["wrong asset","wrong payer","wrong principal","wrong terms","wrong id","wrong chain","wrong condition",
    "wrong arbiter","wrong end","extra data","extra condition","invalid flag","short window","short refund",
    "early release","early refund","objected release","wrong state","late funding","changed transaction",
    "wrong tx index","wrong tx selector","wrong tx amount","wrong tx condition",
    "truncated calldata","trailing calldata","wrong fee value","expired quote","oversized finalized root",
    "changed block"] as const)("holds %s evidence",async fault=>{
    const x=fixture();try{
      if(fault==="wrong asset")x.receipt.logs[0].address=addr("4");
      if(fault==="wrong payer")x.receipt.from=addr("4");
      if(fault==="wrong principal")x.receipt.logs[0].data=words(1);
      if(fault==="wrong terms")x.pin.terms_hash=d("f");
      if(fault==="wrong id")x.receipt.logs[1].topics[1]=words(18);
      if(fault==="short window")x.pin.minimum_remaining_window_seconds=3600;
      if(fault==="short refund")x.pin.minimum_refund_delay_seconds=172802;
      if(fault==="early release")x.current.status=2;
      if(fault==="early refund")x.current.status=3;
      if(fault==="objected release"){x.f.timestamp=quantity(end);x.current.status=2;x.current.objected=true;}
      if(fault==="wrong state")x.current.status=0;
      if(fault==="late funding")x.b.timestamp=quantity(start+3600);
      if(fault==="changed transaction")x.raw.hash=d("f");
      if(fault==="wrong tx index")x.raw.transactionIndex="0x1";
      if(fault==="wrong tx selector")x.raw.input="0x37bdc99b";
      if(fault==="wrong tx amount")x.raw.input=x.makeInput(5,1);
      if(fault==="wrong tx condition")x.raw.input=x.makeInput(1);
      if(fault==="truncated calldata")x.raw.input="0x8952f925";
      if(fault==="trailing calldata")x.raw.input+="00";
      if(fault==="wrong fee value")x.raw.value="0x7c";
      if(fault==="expired quote")x.raw.input=x.makeInput(5,25000000,start+1);
      if(fault==="oversized finalized root")x.f.number="0x20000000000000";
      let reads=0;
      const rpc:BullBaseRpc=async(m,p)=>{
        const v=await x.rpc(m,p);
        if(m==="eth_chainId"&&fault==="wrong chain")return "0x1";
        if(m==="eth_getBlockByNumber"&&p[0]===x.b.number&&fault==="changed block"&&++reads>1)
          return {...x.b,hash:d("f")};
        if(m==="eth_call"){
          const {data}=p[0] as {data:string};
          if(data.startsWith("0x3c5da3e1")){
            if(fault==="wrong condition")return words(32,1,32,1,arbiter,128,end,0);
            if(fault==="wrong arbiter")return words(32,1,32,5,payer,128,end,0);
            if(fault==="wrong end")return words(32,1,32,5,arbiter,128,end-1,0);
            if(fault==="extra data")return words(32,1,32,5,arbiter,128,end,1,0);
            if(fault==="extra condition")return words(32,2,32,5,arbiter,128,end,0);
          }
          if(fault==="invalid flag"&&data.startsWith("0x1845a4af"))return words(2);
        }
        return v;
      };
      await expect(x.observe(rpc)).rejects.toThrow();
    }finally{x.sql.db.close();}
  });
  it("does not treat pruned or unfinalized receipts and RPC outages as no effect",async()=>{
    const x=fixture();try{
      expect(await x.observe(async(m,p)=>m==="eth_getTransactionReceipt"?null:x.rpc(m,p))).toBeNull();
      expect(await x.observe(async(m,p)=>m==="eth_getBlockByNumber"&&p[0]==="finalized"?{...x.f,number:"0x63"}:x.rpc(m,p))).toBeNull();
      await expect(x.observe(async()=>{throw Error("archive unavailable");})).rejects.toMatchObject({code:"BULL_X402_LOCK_RPC_UNAVAILABLE",retryable:true});
      expect(x.journal.read(n,auth)?.candidate?.funding_transaction_hash).toBe(funding);
    }finally{x.sql.db.close();}
  });
  it("rechecks host permission and exact approved pin after asynchronous observations",async()=>{
    const x=fixture();try{
      let allowed=true;
      const authority={allows:()=>allowed};
      await expect(x.observe(async(m,p)=>{if(m==="eth_call")allowed=false;return x.rpc(m,p);},authority)).rejects.toThrow("BULL_X402_HOST_AUTHORITY_REQUIRED");
      let changed=false;
      await expect(x.observe(async(m,p)=>{if(m==="eth_call")changed=true;return x.rpc(m,p);},auth,
        ()=>changed?{...x.pin,minimum_remaining_window_seconds:3499}:x.pin)).rejects.toThrow();
      await expect(x.observe(x.rpc,auth,()=>({...x.pin,reservation_id:hash("wrong")}))).rejects.toThrow();
    }finally{x.sql.db.close();}
  });
});

const releaseTopic="0x3bfce8de0db7450cc169b94323c210e69a36c6a4a58c9f5d96bec4973adce392";
const refundTopic="0x7ca5472b7ea78c2c0141c5a12ee6d170cf4ce8ed06be3d22c8252ddfc7a6a2c4";
const owedTopic="0x7db67ca0eaf1eb1df6356349ae960f6d765d6ac9107e8ba57035a12bab0d5290";
const terminalTx=d("d"),caller=addr("4");

/** Synthetic historical RPC extension of the actual unsigned prepare fixture.
 * No actual terminal transaction, credit claim or EVM execution is asserted. */
function terminalFixture(kind:"release"|"refund"="release",deferred=false){
  const x=fixture();
  const blockNumber=105;
  const terminalTimestamp=kind==="release"?end:expiry+1;
  const recipient=kind==="release"?payee:payer;
  const topic=kind==="release"?releaseTopic:refundTopic;
  x.current.status=kind==="release"?2:3;
  x.current.objected=kind==="refund";
  x.f.timestamp=quantity(terminalTimestamp+20);
  const blocks=Array.from({length:9},(_,i)=>{
    const n=101+i;
    const timestamp=n<blockNumber?start+30+i:terminalTimestamp+n-blockNumber;
    return {number:quantity(n),hash:"0x"+n.toString(16).padStart(64,"0"),
      timestamp:quantity(timestamp),transactions:n===blockNumber?[terminalTx]:[]};
  });
  const terminalBlock=blocks[4];
  const log=(address:string,topics:string[],data:string)=>({
    address,topics,data,transactionHash:terminalTx,blockHash:terminalBlock.hash,
    transactionIndex:"0x0",blockNumber:terminalBlock.number,removed:false,
  });
  const event=log(base.agreement,[topic,words(id),words(recipient)],words(25000000));
  const payout=deferred
    ?log(base.agreement,[owedTopic,words(base.token),words(recipient)],words(25000000))
    :log(base.token,[transfer,words(base.agreement),words(recipient)],words(25000000));
  const receipt={transactionHash:terminalTx,blockHash:terminalBlock.hash,
    blockNumber:terminalBlock.number,transactionIndex:"0x0",from:caller,to:base.agreement as string,
    status:"0x1",logs:[payout,structuredClone(event)]};
  const raw={hash:terminalTx,blockHash:terminalBlock.hash,blockNumber:terminalBlock.number,
    transactionIndex:"0x0",from:caller,to:base.agreement as string,value:"0x0",
    input:(kind==="release"?"0x37bdc99b":"0x278ecde1")+word(id)};
  const queryLogs=[event];
  const rpc:BullBaseRpc=async(method,p)=>{
    if(method==="eth_getBlockByNumber"){
      const found=blocks.find(b=>b.number===p[0]);
      if(found)return structuredClone(found);
    }
    if(method==="eth_getTransactionReceipt"&&p[0]===terminalTx)return structuredClone(receipt);
    if(method==="eth_getTransactionByHash"&&p[0]===terminalTx)return structuredClone(raw);
    if(method==="eth_getLogs"){
      expect(p).toEqual([{address:base.agreement,blockHash:terminalBlock.hash,topics:[topic,words(id)]}]);
      return structuredClone(queryLogs);
    }
    if(method==="eth_call"){
      const call=p[0] as {to:string;data:string},anchor=p[1] as {blockHash:string;requireCanonical:boolean};
      const b=blocks.find(b=>b.hash===anchor.blockHash);
      if(b){
        expect(call.to).toBe(base.agreement);expect(anchor.requireCanonical).toBe(true);
        const n=Number(BigInt(b.number));
        const status=n<blockNumber?1:x.current.status;
        if(call.data==="0xd5a7420d"+word(id))return words(payer,payee,base.token,25000000,expiry,status,termsHash);
        if(call.data==="0x3c5da3e1"+word(id))return words(32,1,32,5,arbiter,128,end,0);
        if(call.data==="0x1845a4af"+word(id)+word(0))return words(x.current.objected?1:0);
      }
    }
    return x.rpc(method,p);
  };
  const discover=(read:BullBaseRpc=rpc,authority=auth,resolve=()=>x.pin,journal=x.journal)=>
    discoverBullX402Terminal(journal,n,authority,resolve,read);
  return {...x,blocks,terminalBlock,receipt,raw,event,queryLogs,rpc,discover,recipient};
}

describe("Bull x402 original direct terminal discovery (synthetic RPC)",()=>{
  it.each([["release",false],["release",true],["refund",false],["refund",true]] as const)
  ("discovers exact %s deferred=%s without granting payout or serving authority",async(kind,deferred)=>{
    const x=terminalFixture(kind,deferred);try{
      const observed=await x.discover();
      expect(observed).toMatchObject({
        lock:{agreement_id:id,transaction_hash:funding,block_hash:first},
        terminal:{kind,transaction_hash:terminalTx,block_hash:x.terminalBlock.hash,
          block_number:105,transaction_index:0,caller,recipient:x.recipient,amount_micro:"25000000",
          token:base.token,contract:base.agreement,
          disposition:deferred?"deferred_credit_observed":"principal_transfer_observed"},
        principal_transfer_observed:!deferred,deferred_credit_observed:deferred,
        credit_claim_qualified:false,nonce_commitment_verified:false,funding_verified:false,
        settlement_verified:false,authorized_to_serve:false,authorized_to_spend:false,replacement_authorized:false,
      });
      expect(observed?.evidence_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
      const reopened=new BullX402NonceJournal(x.sql,f=>x.sql.transaction(f),()=>(start+1)*1000);
      expect(await x.discover(x.rpc,auth,()=>x.pin,reopened)).toEqual(observed);
      expect(reopened.read(n,auth)?.candidate?.funding_transaction_hash).toBe(funding);
    }finally{x.sql.db.close();}
  });
  it("an open state never initiates log discovery or replacement",async()=>{
    const x=terminalFixture();try{
      x.current.status=1;
      let searches=0;
      expect(await x.discover(async(m,p)=>{if(m==="eth_getLogs")searches++;return x.rpc(m,p);})).toBeNull();
      expect(searches).toBe(0);
      expect(x.journal.read(n,auth)?.candidate?.funding_transaction_hash).toBe(funding);
    }finally{x.sql.db.close();}
  });
  it.each(["missing event","duplicate event","wrong event id","wrong event recipient","wrong event amount",
    "wrong event block","wrong event index","wrong receipt event","missing receipt event","wrong token",
    "wrong principal","wrong beneficiary","duplicate transfer","transfer and credit","wrong calldata",
    "wrong value","wrong caller","wrong raw position","indirect call","reverted","early release",
    "late release","objected release","early refund","changed terminal anchor","wrong predecessor"] as const)
  ("rejects %s",async fault=>{
    const x=terminalFixture(fault==="early refund"?"refund":"release");try{
      if(fault==="missing event")x.queryLogs.length=0;
      if(fault==="duplicate event")x.queryLogs.push(structuredClone(x.event));
      if(fault==="wrong event id")x.event.topics[1]=words(999);
      if(fault==="wrong event recipient")x.event.topics[2]=words(addr("5"));
      if(fault==="wrong event amount")x.event.data=words(1);
      if(fault==="wrong event block")x.event.blockHash=d("f");
      if(fault==="wrong event index")x.event.transactionIndex="0x1";
      if(fault==="wrong receipt event")x.receipt.logs[1].data=words(1);
      if(fault==="missing receipt event")x.receipt.logs.pop();
      if(fault==="wrong token")x.receipt.logs[0].address=addr("5");
      if(fault==="wrong principal")x.receipt.logs[0].data=words(1);
      if(fault==="wrong beneficiary")x.receipt.logs[0].topics[2]=words(addr("5"));
      if(fault==="duplicate transfer")x.receipt.logs.push(structuredClone(x.receipt.logs[0]));
      if(fault==="transfer and credit")x.receipt.logs.push({...x.receipt.logs[0],
        address:base.agreement,topics:[owedTopic,words(base.token),words(x.recipient)]});
      if(fault==="wrong calldata")x.raw.input="0x278ecde1"+word(id);
      if(fault==="wrong value")x.raw.value="0x1";
      if(fault==="wrong caller")x.raw.from=addr("5");
      if(fault==="wrong raw position")x.raw.transactionIndex="0x1";
      if(fault==="indirect call"){x.raw.to=addr("5");x.receipt.to=addr("5");}
      if(fault==="reverted")x.receipt.status="0x0";
      if(fault==="early release")x.terminalBlock.timestamp=quantity(end-1);
      if(fault==="late release"){
        x.terminalBlock.timestamp=quantity(expiry+1);x.f.timestamp=quantity(expiry+20);
      }
      if(fault==="objected release")x.current.objected=true;
      if(fault==="early refund")x.terminalBlock.timestamp=quantity(expiry);
      let rawRead=false;
      const read:BullBaseRpc=async(m,p)=>{
        const value=await x.rpc(m,p);
        if(m==="eth_getTransactionByHash"&&p[0]===terminalTx)rawRead=true;
        if(fault==="changed terminal anchor"&&rawRead&&m==="eth_getBlockByNumber"&&p[0]===x.terminalBlock.number)
          return {...x.terminalBlock,hash:d("f")};
        if(fault==="wrong predecessor"&&m==="eth_call"&&(p[1] as {blockHash:string}).blockHash===x.blocks[3].hash&&
          (p[0] as {data:string}).data.startsWith("0xd5a7420d"))
          return words(payer,payee,base.token,25000000,expiry,2,termsHash);
        return value;
      };
      await expect(x.discover(read)).rejects.toThrow();
      expect(x.journal.read(n,auth)?.candidate?.funding_transaction_hash).toBe(funding);
    }finally{x.sql.db.close();}
  });
  it.each(["missing","unfinalized","orphan","outage"] as const)("holds %s terminal receipt",async fault=>{
    const x=terminalFixture();try{
      const read:BullBaseRpc=async(m,p)=>{
        if(m==="eth_getTransactionReceipt"&&p[0]===terminalTx){
          if(fault==="missing")return null;
          if(fault==="unfinalized")return {...x.receipt,blockNumber:"0xff"};
          if(fault==="orphan")return {...x.receipt,blockHash:d("f")};
          if(fault==="outage")throw Error("archive unavailable");
        }
        return x.rpc(m,p);
      };
      const result=x.discover(read);
      if(fault==="outage")await expect(result).rejects.toMatchObject({code:"BULL_X402_LOCK_RPC_UNAVAILABLE",retryable:true});
      else expect(await result).toBeNull();
      expect(x.journal.read(n,auth)?.candidate?.funding_transaction_hash).toBe(funding);
    }finally{x.sql.db.close();}
  });
  it("rechecks authority and plan after terminal RPC awaits",async()=>{
    const x=terminalFixture();try{
      let allowed=true,changed=false;
      const authority={allows:()=>allowed};
      await expect(x.discover(async(m,p)=>{if(m==="eth_getLogs")allowed=false;return x.rpc(m,p);},authority))
        .rejects.toThrow("BULL_X402_HOST_AUTHORITY_REQUIRED");
      await expect(x.discover(async(m,p)=>{if(m==="eth_getLogs")changed=true;return x.rpc(m,p);},auth,
        ()=>changed?{...x.pin,minimum_remaining_window_seconds:3499}:x.pin)).rejects.toThrow();
      expect(x.journal.read(n,auth)?.candidate?.funding_transaction_hash).toBe(funding);
    }finally{x.sql.db.close();}
  });
  it("fails closed with typed DomainError on throwing/non-function pin readers and malformed/revoked journals",async()=>{
    const x=terminalFixture();try{
      await expect(
        x.discover(x.rpc,auth,()=>{throw new Error("pin store offline");}),
      ).rejects.toMatchObject({code:"BULL_X402_LOCK_EVIDENCE_MISMATCH",status:409});

      await expect(
        x.discover(x.rpc,auth,null as unknown as ()=>typeof x.pin),
      ).rejects.toMatchObject({code:"BULL_X402_LOCK_EVIDENCE_MISMATCH",status:409});

      const revokedJournal=Proxy.revocable(x.journal,{});
      revokedJournal.revoke();
      await expect(
        x.discover(x.rpc,auth,()=>x.pin,revokedJournal.proxy),
      ).rejects.toMatchObject({code:"BULL_X402_LOCK_EVIDENCE_MISMATCH",status:409});

      await expect(
        x.discover(x.rpc,auth,()=>x.pin,null as unknown as BullX402NonceJournal),
      ).rejects.toMatchObject({code:"BULL_X402_LOCK_EVIDENCE_MISMATCH",status:409});

      const dispAuth={allows:()=>true,qualifyDisposition:()=>null};
      const secondaryRpc:BullBaseRpc=(m,p)=>x.rpc(m,p);
      await expect(
        reconcileBullX402Disposition(revokedJournal.proxy,n,dispAuth,()=>x.pin,x.rpc,secondaryRpc),
      ).rejects.toMatchObject({code:"BULL_X402_LOCK_EVIDENCE_MISMATCH",status:409});
      await expect(
        reconcileBullX402Disposition({} as unknown as BullX402NonceJournal,n,dispAuth,()=>x.pin,x.rpc,secondaryRpc),
      ).rejects.toMatchObject({code:"BULL_X402_LOCK_EVIDENCE_MISMATCH",status:409});
    }finally{x.sql.db.close();}
  });
});
