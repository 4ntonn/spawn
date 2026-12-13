import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {hash} from "../src/common";
import {BullFundedOrderStore} from "../src/external-work/bull-funded-order";
import {BullX402NonceJournal,type BullX402Offer} from "../src/external-work/bull-x402-nonce";
import {requireBaseBullCrossRailExclusive,requireBaseBullCrossRailMount} from "../src/external-work/bull-cross-rail-lock";
import {terms} from "./bull-base-signed-fixtures";
import {TestSql} from "./sql";
const initial=terms.expires_at_seconds-300;
const tx=(c:string)=>"0x"+c.repeat(64);
const nonce="nonce_cross_rail_01",id=terms.order_id;
const auth={allows:()=>true};
function offer():BullX402Offer{
  return {request_id:"x402-request-1",buyer_installation:terms.buyer_installation,seller_installation:terms.seller_installation,
    payer:terms.payer,service_revision:terms.service_revision,request_digest:hash("exact x402 request"),
    issued_at_seconds:initial,expires_at_seconds:initial+60,
    requirements:{scheme:"bull-agreement",network:"eip155:8453",asset:terms.token,amount:terms.amount_micro,
      payTo:terms.payee,maxTimeoutSeconds:60,extra:{nonce,arbiter:terms.arbiter,windowSeconds:60,maxWindowSeconds:3600,resource:hash("resource")}}};
}
const approvals={
  buyer:{role:"buyer" as const,owner_id:"buyer-owner",installation_id:terms.buyer_installation,wallet:terms.payer,order_digest:hash(terms),receipt_id:"buyer-approval"},
  seller:{role:"seller" as const,owner_id:"seller-owner",installation_id:terms.seller_installation,wallet:terms.payee,order_digest:hash(terms),receipt_id:"seller-approval"},
};
const receipt=(funding:string,agreement_id="7")=>({transaction_hash:funding,agreement_id,block_number:21,block_hash:tx("c")});
describe("Base Bull shared original lock exclusivity",()=>{
  let dir:string,sql:TestSql,orders:BullFundedOrderStore,x402:BullX402NonceJournal,now:number;
  function open(){
    const s=new TestSql();s.db.close();s.db=new DatabaseSync(join(dir,"locks.sqlite"));
    const atomic=<T>(fn:()=>T)=>s.transaction(fn);
    return {sql:s,orders:new BullFundedOrderStore(s,atomic,()=>now),x402:new BullX402NonceJournal(s,atomic,()=>now)};
  }
  function restart(){sql.db.close();({sql,orders,x402}=open());}
  function issue(){const o=x402.issue(offer(),auth);return o.offer_digest;}
  function reserve(digest:string,funding=tx("a"),agreement="7"){return x402.reserve({nonce,offer_digest:digest,candidate:{funding_transaction_hash:funding,agreement_id:agreement}},auth);}
  beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),"bull-cross-rail-"));now=initial*1000;({sql,orders,x402}=open());orders.reserve(terms,approvals);});
  afterEach(()=>{sql.db.close();rmSync(dir,{recursive:true,force:true});});
  it("rejects a second rail on an already bound funding hash before independent verification",()=>{
    orders.bindFundingTransaction(id,tx("a"));
    const d=issue();expect(()=>reserve(d,tx("a"),"8")).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    expect(x402.read(nonce,auth)?.candidate).toBeNull();
    restart();expect(orders.read(id)?.funding_tx).toBe(tx("a"));
    expect(()=>reserve(d,tx("a"),"8")).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
  });
  it("rejects the same confirmed agreement even with a different hash",async()=>{
    orders.bindFundingTransaction(id,tx("a"));
    await orders.confirmFunding(id,async()=>receipt(tx("a")));
    const d=issue();expect(()=>reserve(d,tx("b"),"7")).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    expect(x402.read(nonce,auth)?.candidate).toBeNull();
    expect(orders.read(id)?.lock?.agreement_id).toBe("7");
  });
  it("retains the x402 original across restart and denies native binding even after expiry",()=>{
    const d=issue();const original=reserve(d);
    restart();now=(initial+61)*1000;
    expect(()=>orders.bindFundingTransaction(id,tx("a"))).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    expect(orders.read(id)?.funding_tx).toBeNull();
    expect(x402.read(nonce,auth)).toEqual({...original,replay:true});
    expect(requireBaseBullCrossRailMount(sql)).toMatchObject({indexAudit:"passed",authorizedToServe:false,authorizedToSpend:false});
  });
  it("rechecks both rails inside the actual funding confirmation after awaited verification",async()=>{
    orders.bindFundingTransaction(id,tx("a"));
    const d=issue(),second=open();let release!:()=>void,entered!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
    try{
      const pending=orders.confirmFunding(id,async()=>{entered();await wait;return receipt(tx("a"));});
      const denied=expect(pending).rejects.toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
      await started;
      // Different tx hash, same eventual agreement ID. Neither is admitted
      // as work from this candidate alone.
      second.x402.reserve({nonce,offer_digest:d,candidate:{funding_transaction_hash:tx("b"),agreement_id:"7"}},auth);
      release();await denied;
      expect(orders.read(id)).toMatchObject({funding_tx:tx("a"),lock:null,status:"funding_submitted",job_id:null});
      expect(second.x402.read(nonce,auth)?.candidate?.funding_transaction_hash).toBe(tx("b"));
    }finally{release();second.sql.db.close();}
  });
  it("allows genuinely disjoint retained locks and audits both indexes",async()=>{
    orders.bindFundingTransaction(id,tx("a"));await orders.confirmFunding(id,async()=>receipt(tx("a")));
    const d=issue();reserve(d,tx("b"),"8");
    expect(requireBaseBullCrossRailMount(sql)).toMatchObject({sharedStorage:true,indexAudit:"passed"});
    const job=vi.fn(()=>id);
    expect((await orders.admitWork(id,async()=>receipt(tx("a")),job)).job_id).toBe(id);
    expect(job).toHaveBeenCalledTimes(1);
    expect(x402.read(nonce,auth)).toMatchObject({authorized_to_serve:false,authorized_to_spend:false});
  });
  it("holds legacy collisions without selecting a winner, including work admission",async()=>{
    orders.bindFundingTransaction(id,tx("a"));await orders.confirmFunding(id,async()=>receipt(tx("a")));
    // Reproduce a valid x402 row from an independently mounted legacy store.
    const legacy=new TestSql();
    try{
      const j=new BullX402NonceJournal(legacy,fn=>legacy.transaction(fn),()=>now);
      const d=j.issue(offer(),auth);j.reserve({nonce,offer_digest:d.offer_digest,candidate:{funding_transaction_hash:tx("a"),agreement_id:"7"}},auth);
      const row=legacy.db.prepare("SELECT * FROM bull_x402_nonce_journal").get()!;
      sql.exec("INSERT INTO bull_x402_nonce_journal(nonce,request_id,offer_digest,offer,agreement_id,funding_tx,reservation_id,reserved_at_seconds) VALUES(?,?,?,?,?,?,?,?)",
        row.nonce,row.request_id,row.offer_digest,row.offer,row.agreement_id,row.funding_tx,row.reservation_id,row.reserved_at_seconds);
    }finally{legacy.db.close();}
    restart();
    expect(()=>requireBaseBullCrossRailMount(sql)).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    expect(()=>orders.read(id)).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    expect(()=>x402.read(nonce,auth)).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    expect(()=>x402.issue(offer(),auth)).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    const job=vi.fn(()=>id);
    await expect(orders.admitWork(id,async()=>receipt(tx("a")),job)).rejects.toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    expect(job).not.toHaveBeenCalled();
    expect(sql.db.prepare("SELECT funding_tx FROM bull_funded_orders WHERE order_id=?").get(id)).toMatchObject({funding_tx:tx("a")});
    expect(sql.db.prepare("SELECT funding_tx FROM bull_x402_nonce_journal WHERE nonce=?").get(nonce)).toMatchObject({funding_tx:tx("a")});
  });
  it("detects hidden legacy native pins and malformed history before a shared mount",()=>{
    orders.bindFundingTransaction(id,tx("a"));
    sql.exec("UPDATE bull_funded_orders SET funding_tx=NULL WHERE order_id=?",id);
    expect(()=>requireBaseBullCrossRailMount(sql)).toThrow("BULL_CROSS_RAIL_LOCK_INDEX_INVALID");
    expect(()=>orders.read(id)).toThrow("BULL_CROSS_RAIL_LOCK_INDEX_INVALID");
    sql.exec("UPDATE bull_funded_orders SET body='not JSON' WHERE order_id=?",id);
    expect(()=>requireBaseBullCrossRailMount(sql)).toThrow("BULL_CROSS_RAIL_LOCK_INDEX_INVALID");
  });
  it("refuses a duplicate funding_tx key in the retained order body",()=>{
  orders.bindFundingTransaction(id,tx("a"));
  const body=(sql.db.prepare("SELECT body FROM bull_funded_orders WHERE order_id=?").get(id) as {body:string}).body;
  sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id=?",body.slice(0,-1)+',"funding_tx":"'+tx("b")+'"}',id);
  expect(()=>requireBaseBullCrossRailMount(sql)).toThrow("BULL_CROSS_RAIL_LOCK_INDEX_INVALID");
});
it("does not mistake a standalone rail or separate database for shared authority",()=>{
    const standalone=new TestSql();
    try{
      const j=new BullX402NonceJournal(standalone,fn=>standalone.transaction(fn),()=>now);
      expect(()=>requireBaseBullCrossRailMount(standalone)).toThrow("BULL_CROSS_RAIL_SHARED_STORAGE_REQUIRED");
      const d=j.issue(offer(),auth);expect(j.reserve({nonce,offer_digest:d.offer_digest,candidate:{funding_transaction_hash:tx("a"),agreement_id:"7"}},auth).candidate).not.toBeNull();
    }finally{standalone.db.close();}
  });
  it("fails closed on invalid rail, getter TOCTOU, coerced objects, extra keys, and hidden keys in requireBaseBullCrossRailExclusive",()=>{
    orders.bindFundingTransaction(id,tx("a"));
    expect(()=>requireBaseBullCrossRailExclusive(sql,"other" as never,{fundingTx:tx("a"),agreementId:null})).toThrow("BULL_CROSS_RAIL_LOCK_INDEX_INVALID");

    let reads=0;
    const toctouLock={
      get fundingTx(){reads+=1;return reads===1?tx("a"):null;},
      agreementId:null,
    };
    const throwingLock={
      get fundingTx(){throw new Error("getter_boom");},
      agreementId:null,
    };
    const coercedLock={
      fundingTx:{toString:()=>tx("a")},
      agreementId:null,
    };
    const hiddenLock={fundingTx:tx("b"),agreementId:null};
    Object.defineProperty(hiddenLock,"hidden",{value:"x",enumerable:false});

    for(const candidate of [
      null,
      undefined,
      toctouLock,
      throwingLock,
      coercedLock,
      {fundingTx:tx("b"),agreementId:null,extra:"smuggled"},
      {fundingTx:tx("b"),agreementId:null,[Symbol("k")]:"smuggled"},
      hiddenLock,
    ]){
      expect(()=>requireBaseBullCrossRailExclusive(sql,"x402",candidate as never)).toThrow("BULL_CROSS_RAIL_LOCK_INDEX_INVALID");
    }
    expect(reads).toBe(0);
  });
});
