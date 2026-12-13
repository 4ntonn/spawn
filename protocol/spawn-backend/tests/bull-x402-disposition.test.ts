import { describe,expect,it } from "vitest";
import { Interface } from "ethers/abi";
import { hash } from "../src/common";
import { BullX402NonceJournal,type BullX402Offer } from "../src/external-work/bull-x402-nonce";
import { reconcileBullX402Disposition } from "../src/external-work/bull-x402-lock";
import { observeBullX402Lock,discoverBullX402Terminal,type BullX402ApprovedLockPin } from "../src/external-work/bull-x402-lock";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import { activeBullSharedSlots,indexOpenBullOrders } from "../src/external-work/bull-provider-capacity";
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


/** The actual historical observer consumes synthetic archived RPC evidence.
 * Work/fee/chain qualification is a trusted HOST FIXTURE, not live evidence.
 * An actual EVM replay separately covers direct and claimed principal. */
function setup(kind:"release"|"refund"="release",deferred=false){
  const x=terminalFixture(kind,deferred);
  let now=expiry+30;
  const tx=<T>(fn:()=>T)=>x.sql.transaction(fn);
  new BullFundedOrderStore(x.sql,tx,()=>now*1000);
  indexOpenBullOrders(x.sql);
  const journal=()=>new BullX402NonceJournal(x.sql,tx,()=>now*1000);
  const qualification={chain_qualification_digest:hash("fixture-only independent chain"),fee_reconciliation_digest:hash("fixture-only fees"),work_disposition_digest:hash("fixture-only job terminal"),mount_audit_digest:hash("fixture-only mount")};
  let allowed=true,qualified=true;
  const authority={allows:()=>allowed,qualifyDisposition:()=>qualified?qualification:null};
  const slots=()=>activeBullSharedSlots(x.sql,"seller");
  const retained=()=>x.sql.db.prepare("SELECT * FROM bull_x402_nonce_journal ORDER BY nonce").all();
  function reconcile(j=journal(),a=x.rpc,b:BullBaseRpc=async(m,p)=>x.rpc(m,p),resolve=()=>x.pin):Promise<any>{
    return reconcileBullX402Disposition(j,n,authority,resolve,a,b);
  }
  return {...x,journal,authority,qualification,slots,retained,reconcile,setNow:(v:number)=>now=v,
    revoke:()=>{allowed=false;},deny:()=>{qualified=false;}};
}
describe("x402 retained terminal disposition and capacity (synthetic RPC, real SQLite)",()=>{
  it.each(["release","refund"] as const)("retains %s on the same original, releases one slot, and recovers exact historical disposition",async kind=>{
    const x=setup(kind);try{
      x.setNow(expiry+30);expect(x.slots()).toBe(1);
      const original=x.journal().read(n,auth)!;
      const result=await x.reconcile();
      expect(result).toMatchObject({status:"original_disposed",replay:false,offer_digest:original.offer_digest,candidate:original.candidate,
        disposition:{proof:{terminal:{kind,transaction_hash:terminalTx,amount_micro:"25000000"},claim:null,offer_digest:original.offer_digest,reservation_id:original.reservation_id},
          qualification:x.qualification,admission_digest:null,job_id:null},
        authorized_to_serve:false,authorized_to_spend:false});
      expect(x.slots()).toBe(0);
      const retained=x.retained();
      const fail=async()=>{throw Error("historical replay must not call RPC");};
      expect(await x.reconcile(x.journal(),fail,async()=>fail())).toEqual({...result,replay:true});
      expect(x.journal().read(n,auth)).toEqual({...result,replay:true});
      expect(x.retained()).toEqual(retained);
      expect(()=>x.journal().reserve({nonce:n,offer_digest:original.offer_digest,candidate:{agreement_id:"99",funding_transaction_hash:d("e")}},auth)).toThrow();
      expect(x.journal().read(n,auth)?.candidate).toEqual(original.candidate);
    }finally{x.sql.db.close();}
  });
  it("holds open agreements, deferred credits and missing original terminal evidence",async()=>{
    const a=setup(),b=setup("release",true),c=setup();
    try{
      a.current.status=1;
      expect(await a.reconcile()).toBeNull();
      expect(await b.reconcile()).toBeNull();
      expect(await c.reconcile(c.journal(),async(m,p)=>m==="eth_getTransactionReceipt"&&p[0]===terminalTx?null:c.rpc(m,p))).toBeNull();
      for(const x of [a,b,c]){expect(x.slots()).toBe(1);expect(x.journal().read(n,auth)?.status).toBe("original_candidate_held");}
    }finally{for(const x of [a,b,c])x.sql.db.close();}
  });
  it("holds a completed transfer if current host chain, fee or work qualification is absent",async()=>{
    const x=setup();try{
      x.deny();const before=x.retained();expect(await x.reconcile()).toBeNull();
      expect(x.retained()).toEqual(before);expect(x.slots()).toBe(1);
    }finally{x.sql.db.close();}
  });
  it("refuses a second RPC with a different canonical terminal block",async()=>{
    const x=setup();try{
      const y=setup();try{
        const old=y.terminalBlock.hash;const changed=d("f");y.terminalBlock.hash=changed;
        y.receipt.blockHash=changed;y.raw.blockHash=changed;y.event.blockHash=changed;
        for(const log of y.receipt.logs)if(log.blockHash===old)log.blockHash=changed;
        await expect(x.reconcile(x.journal(),x.rpc,y.rpc)).rejects.toMatchObject({code:"BULL_X402_DISPOSITION_EVIDENCE_MISMATCH"});
        expect(x.slots()).toBe(1);
      }finally{y.sql.db.close();}
    }finally{x.sql.db.close();}
  });
  it("rechecks current original authority after an awaited terminal read",async()=>{
    const x=setup();try{
      await expect(x.reconcile(x.journal(),x.rpc,async(m,p)=>{const v=await x.rpc(m,p);if(m==="eth_getLogs")x.revoke();return v;}))
        .rejects.toMatchObject({code:"BULL_X402_HOST_AUTHORITY_REQUIRED"});
      expect(x.slots()).toBe(1);
    }finally{x.sql.db.close();}
  });
  it.each(["receipt digest","terminal identity","original admission"] as const)("holds capacity when retained %s is corrupted",async fault=>{
    const x=setup();try{
      x.setNow(expiry+30);const result=await x.reconcile();expect(result).not.toBeNull();expect(x.slots()).toBe(0);
      const receipt=structuredClone(result.disposition);
      if(fault==="receipt digest")receipt.disposition_digest=hash("wrong");
      if(fault==="terminal identity"){
        receipt.proof.terminal.amount_micro="1";const {disposition_digest:_,...body}=receipt;receipt.disposition_digest=hash(body);
      }
      if(fault==="original admission"){
        receipt.admission_digest=hash("other original");receipt.job_id="other-job";
        const {disposition_digest:_,...body}=receipt;receipt.disposition_digest=hash(body);
      }
      x.sql.exec("UPDATE bull_x402_nonce_journal SET disposition=? WHERE nonce=?",JSON.stringify(receipt),n);
      expect(()=>x.journal().read(n,auth)).toThrow("BULL_X402_JOURNAL_CORRUPT");
      expect(x.slots()).toBe(1);
    }finally{x.sql.db.close();}
  });
  it("rejects duplicate JSON keys in the retained disposition",async()=>{const x=setup();try{x.setNow(expiry+30);await x.reconcile();expect(x.slots()).toBe(0);x.sql.db.prepare("UPDATE bull_x402_nonce_journal SET disposition=replace(disposition,'\"job_id\":null','\"job_id\":null,\"job_id\":null') WHERE nonce=?").run(n);expect(()=>x.journal().read(n,auth)).toThrow("BULL_X402_JOURNAL_CORRUPT");expect(x.slots()).toBe(1);}finally{x.sql.db.close();}});it("keeps original cross-rail exclusion even after capacity release",async()=>{
    const x=setup();try{
      x.setNow(expiry+30);await x.reconcile();expect(x.slots()).toBe(0);
      x.sql.exec("INSERT INTO bull_funded_orders(order_id,chain,funding_tx,agreement_id,terminal_tx,body) VALUES(?,?,?,?,?,?)","legacy-collision","base",funding,id,null,JSON.stringify({terms:{seller_installation:"foreign"},status:"funded"}));
      expect(x.slots()).toBe(1);
      expect(()=>x.journal().read(n,auth)).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    }finally{x.sql.db.close();}
  });
});
