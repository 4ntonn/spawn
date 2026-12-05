import { DatabaseSync } from "node:sqlite";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach,afterEach,describe,expect,it } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import { BullX402NonceJournal,type BullX402Offer } from "../src/external-work/bull-x402-nonce";
import * as capacity from "../src/external-work/bull-provider-capacity";
const {bullOrderCapacityHeld,indexOpenBullOrders}=capacity;
function activeBullSharedSlots(sql:TestSql,seller:string):number{
  const fn=Reflect.get(capacity,"activeBullSharedSlots") as (s:TestSql,v:string)=>number;
  expect(fn).toBeTypeOf("function");
  return fn(sql,seller);
}
function issueWithinCapacity(journal:BullX402NonceJournal,offer:BullX402Offer,max:number){
  const fn=Reflect.get(journal,"issueWithinCapacity") as (v:BullX402Offer,a:{allows:()=>boolean},m:number)=>ReturnType<BullX402NonceJournal["issue"]>;
  expect(fn).toBeTypeOf("function");return fn.call(journal,offer,{allows:()=>true},max);
}
function auditCapacityScopes(journal:BullX402NonceJournal){
  const fn=Reflect.get(journal,"auditCapacityScopes") as ()=>unknown;
  expect(fn).toBeTypeOf("function");return fn.call(journal);
}
import { terms } from "./bull-base-signed-fixtures";
import { bullTermsHash } from "../src/external-work/bull-hire";
import { TestSql } from "./sql";

const now=(terms.expires_at_seconds-300)*1000;
const h=(n:number)=>"0x"+n.toString(16).padStart(64,"0");
const seller=terms.seller_installation,other="other-seller";
const auth={allows:()=>true};
function offer(id:string,sellerId:string=seller):BullX402Offer{
  return {request_id:"request-"+id,buyer_installation:terms.buyer_installation,seller_installation:sellerId,
    payer:terms.payer,service_revision:terms.service_revision,request_digest:hash("request-"+id),
    issued_at_seconds:now/1000,expires_at_seconds:now/1000+60,
    requirements:{scheme:"bull-agreement",network:"eip155:8453",asset:terms.token,amount:terms.amount_micro,
      payTo:terms.payee,maxTimeoutSeconds:60,extra:{nonce:"capacity-"+id,arbiter:terms.arbiter,windowSeconds:60,maxWindowSeconds:3600,resource:hash("resource-"+id)}}};
}
describe("shared Bull provider capacity (actual file-backed SQLite)",()=>{
  let dir:string,sql:TestSql,orders:BullFundedOrderStore,x402:BullX402NonceJournal,clock:number;
  const tx=<T>(fn:()=>T)=>sql.transaction(fn);
  function open(){
    sql=new TestSql();sql.db.close();sql.db=new DatabaseSync(join(dir,"capacity.sqlite"));
    orders=new BullFundedOrderStore(sql,tx,()=>clock);
    indexOpenBullOrders(sql);
  }
  function mount(){x402=new BullX402NonceJournal(sql,tx,()=>clock);indexOpenBullOrders(sql);}
  function restart(){sql.db.close();open();mount();}
  function seedOrder(id:string,n:number,sellerId:string=seller,state="released",terminalKind="release"){
    const {commitment:_c,terms_hash:_th,...base}=terms;
    const selected={...base,order_id:id,seller_installation:sellerId};
    const commitment=hash(selected),t={...selected,commitment,terms_hash:bullTermsHash("base",commitment)};
    orders.reserve(t,{
      buyer:{role:"buyer",owner_id:"buyer-owner",installation_id:t.buyer_installation,wallet:t.payer,order_digest:hash(t),receipt_id:"buyer-"+id},
      seller:{role:"seller",owner_id:"seller-owner",installation_id:t.seller_installation,wallet:t.payee,order_digest:hash(t),receipt_id:"seller-"+id},
    });
    // Seed already-retained terminal history, not a claim of chain settlement.
    const row=orders.read(id)!;
    const lock={transaction_hash:h(n),agreement_id:String(n),block_number:5,block_hash:h(1000)};
    const terminal={...lock,transaction_hash:h(n+500),kind:terminalKind,recipient:t.payee,contract:t.contract,token:t.token,amount_micro:t.amount_micro};
    const body={...row,funding_tx:lock.transaction_hash,lock,status:state,
      settlement_check:state==="funded"?"awaiting_evidence":"confirmed",terminal:state==="funded"?null:terminal};
    sql.exec("UPDATE bull_funded_orders SET funding_tx=?,agreement_id=?,terminal_tx=?,body=? WHERE order_id=?",
      lock.transaction_hash,lock.agreement_id,state==="funded"?null:terminal.transaction_hash,JSON.stringify(body),id);
  }
  function candidate(id:string,n:number,agreement=String(n),sellerId:string=seller){
    const o=offer(id,sellerId),issued=x402.issue(o,auth);
    return x402.reserve({nonce:o.requirements.extra.nonce,offer_digest:issued.offer_digest,
      candidate:{funding_transaction_hash:h(n),agreement_id:agreement}},auth);
  }
  function legacyCollision(id:string,n:number,agreement=String(n),sellerId:string=seller){
    const legacy=new TestSql();
    try{
      const j=new BullX402NonceJournal(legacy,fn=>legacy.transaction(fn),()=>clock);
      const o=offer(id,sellerId),issued=j.issue(o,auth);
      j.reserve({nonce:o.requirements.extra.nonce,offer_digest:issued.offer_digest,
        candidate:{funding_transaction_hash:h(n),agreement_id:agreement}},auth);
      const row=legacy.db.prepare("SELECT * FROM bull_x402_nonce_journal").get()!;
      const columns=sql.db.prepare("PRAGMA table_info(bull_x402_nonce_journal)").all();
      const scoped=columns.some(c=>c.name==="seller_installation");
      const names="nonce,request_id,offer_digest,offer,agreement_id,funding_tx,reservation_id,reserved_at_seconds,admission";
      const values=[row.nonce,row.request_id,row.offer_digest,row.offer,row.agreement_id,row.funding_tx,row.reservation_id,row.reserved_at_seconds,row.admission];
      if(scoped)values.push(row.seller_installation);
      sql.exec("INSERT INTO bull_x402_nonce_journal("+names+(scoped?",seller_installation":"")+") VALUES("+values.map(()=>"?").join(",")+")",...values);
    }finally{legacy.db.close();}
  }
  function retained(){
    return {funded:sql.db.prepare("SELECT * FROM bull_funded_orders ORDER BY order_id").all(),
      x402:sql.db.prepare("SELECT * FROM bull_x402_nonce_journal ORDER BY nonce").all()};
  }
  beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),"bull-shared-capacity-"));clock=now;open();});
  afterEach(()=>{sql.db.close();rmSync(dir,{recursive:true,force:true});});

  it("preserves standalone capacity and does not create an x402 journal on a read",()=>{
    seedOrder("settled",7);seedOrder("open",8,seller,"funded");
    expect(activeBullSharedSlots(sql,seller)).toBe(1);
    expect(bullOrderCapacityHeld(sql,"settled")).toBe(false);
    expect(bullOrderCapacityHeld(sql,"missing")).toBeNull();
    expect(sql.db.prepare("SELECT name FROM sqlite_master WHERE name='bull_x402_nonce_journal'").get()).toBeUndefined();
  });
  it.each(["hash","agreement"] as const)("retains a terminal-looking funded slot when the opposite original collides by %s",mode=>{
    seedOrder("held",7);seedOrder("healthy",8);seedOrder("other-open",9,other,"funded");
    mount();legacyCollision("collision",mode==="hash"?7:10,mode==="hash"?"10":"7");
    const before=retained();
    expect(()=>orders.read("held")).toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    // Two unresolved reservations; never treat this as a count of unique
    // economic payments or choose a winning rail.
    expect(activeBullSharedSlots(sql,seller)).toBe(2);
    expect(bullOrderCapacityHeld(sql,"held")).toBe(true);
    expect(bullOrderCapacityHeld(sql,"healthy")).toBe(false);
    expect(activeBullSharedSlots(sql,other)).toBe(1);
    restart();
    expect(activeBullSharedSlots(sql,seller)).toBe(2);
    expect(retained()).toEqual(before);
  });
  it.each(["hidden hash","moved agreement","numeric agreement","wrong order id","wrong chain","invalid hash","out-of-range agreement"] as const)
  ("does not reopen a slot with %s in retained terminal history",fault=>{
    seedOrder("held",7);seedOrder("healthy",8);
    mount();
    const row=orders.read("held")!,body=structuredClone(row) as any;
    if(fault==="hidden hash")sql.exec("UPDATE bull_funded_orders SET funding_tx=NULL WHERE order_id='held'");
    if(fault==="moved agreement")sql.exec("UPDATE bull_funded_orders SET agreement_id='77' WHERE order_id='held'");
    if(fault==="numeric agreement"){body.lock.agreement_id=7;sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id='held'",JSON.stringify(body));}
    if(fault==="wrong order id"){body.terms.order_id="different";sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id='held'",JSON.stringify(body));}
    if(fault==="wrong chain"){body.terms.chain="arc";sql.exec("UPDATE bull_funded_orders SET body=? WHERE order_id='held'",JSON.stringify(body));}
    if(fault==="invalid hash"){body.funding_tx="broken";sql.exec("UPDATE bull_funded_orders SET funding_tx=?,body=? WHERE order_id='held'","broken",JSON.stringify(body));}
    if(fault==="out-of-range agreement"){const huge=(1n<<256n).toString();body.lock.agreement_id=huge;sql.exec("UPDATE bull_funded_orders SET agreement_id=?,body=? WHERE order_id='held'",huge,JSON.stringify(body));}
    expect(()=>orders.read("held")).toThrow("BULL_CROSS_RAIL_LOCK_INDEX_INVALID");
    expect(bullOrderCapacityHeld(sql,"held")).toBe(true);
    expect(activeBullSharedSlots(sql,seller)).toBe(1);
    expect(bullOrderCapacityHeld(sql,"healthy")).toBe(false);
  });
  it("counts retained x402 offers and candidates without treating expiry as no effect",()=>{
    seedOrder("settled",7);mount();
    x402.issue(offer("unbound"),auth);candidate("bound",8);candidate("foreign",9,"9",other);
    expect(activeBullSharedSlots(sql,seller)).toBe(2);
    expect(activeBullSharedSlots(sql,other)).toBe(1);
    clock+=61_000;restart();
    expect(activeBullSharedSlots(sql,seller)).toBe(2);
    expect(activeBullSharedSlots(sql,other)).toBe(1);
  });
  it.each(["missing","embedded NUL","substituted seller"] as const)("holds %s scope rather than silently discarding it",fault=>{
    mount();candidate("corrupt",8);
    const o=offer("corrupt");
    const body=fault==="missing"?{}:{...o,seller_installation:fault==="embedded NUL"?seller+"\u0000hidden":other};
    sql.exec("UPDATE bull_x402_nonce_journal SET offer=?",JSON.stringify(body));
    expect(()=>activeBullSharedSlots(sql,seller)).toThrow("BULL_CROSS_RAIL_CAPACITY_SCOPE_UNKNOWN");
    expect(()=>activeBullSharedSlots(sql,other)).toThrow("BULL_CROSS_RAIL_CAPACITY_SCOPE_UNKNOWN");
  });
  it("holds a legacy scope until an explicit quiesced original audit fills only the derived index",()=>{
    mount();candidate("legacy",8);
    sql.exec("UPDATE bull_x402_nonce_journal SET seller_installation=NULL");
    const before=retained();
    expect(()=>activeBullSharedSlots(sql,seller)).toThrow("BULL_CROSS_RAIL_CAPACITY_SCOPE_UNKNOWN");
    expect(x402.read("capacity-legacy",auth)?.candidate?.funding_transaction_hash).toBe(h(8));
    expect(auditCapacityScopes(x402)).toMatchObject({verified:1,indexed:1,authorizedToSpend:false,authorizedToServe:false});
    expect(activeBullSharedSlots(sql,seller)).toBe(1);
    expect(retained().funded).toEqual(before.funded);
    expect(retained().x402.map(r=>({...r,seller_installation:null}))).toEqual(before.x402);
    restart();expect(activeBullSharedSlots(sql,seller)).toBe(1);
    expect(auditCapacityScopes(x402)).toMatchObject({verified:1,indexed:0});
  });
  it("does not backfill any scope when a retained offer digest fails the quiesced audit",()=>{
    mount();candidate("good",8);candidate("tampered",9);
    sql.exec("UPDATE bull_x402_nonce_journal SET seller_installation=NULL");
    sql.exec("UPDATE bull_x402_nonce_journal SET offer_digest=? WHERE nonce='capacity-tampered'",hash("bad"));
    const before=retained();
    expect(()=>auditCapacityScopes(x402)).toThrow("BULL_X402_JOURNAL_CORRUPT");
    expect(retained()).toEqual(before);
  });
  it("atomically consumes a provider slot on first issue, but never on exact replay",()=>{
    seedOrder("open",7,seller,"funded");mount();
    const first=issueWithinCapacity(x402,offer("first"),2);
    expect(first.replay).toBe(false);
    expect(activeBullSharedSlots(sql,seller)).toBe(2);
    const before=retained();
    expect(()=>issueWithinCapacity(x402,offer("second"),2)).toThrow("BULL_PROVIDER_AT_CAPACITY");
    expect(retained()).toEqual(before);
    restart();
    expect(issueWithinCapacity(x402,offer("first"),1)).toEqual({...first,replay:true});
    expect(()=>issueWithinCapacity(x402,{...offer("first"),request_digest:hash("changed")},3)).toThrow("BULL_X402_ORIGINAL_OFFER_REQUIRED");
    expect(activeBullSharedSlots(sql,seller)).toBe(2);
    expect(issueWithinCapacity(x402,offer("foreign",other),1).replay).toBe(false);
    expect(activeBullSharedSlots(sql,other)).toBe(1);
  });
  it("does not allow shared offer issue before shared storage is mounted",()=>{
    // The actual x402 table exists but the joint capacity initializer has not run.
    mount();sql.exec("DROP INDEX IF EXISTS bull_terminal_order_slots_by_seller");
    const before=retained();
    expect(()=>issueWithinCapacity(x402,offer("held"),2)).toThrow("BULL_PROVIDER_CAPACITY_UNVERIFIED");
    expect(retained()).toEqual(before);
  });
  it("propagates a missing shared index column rather than classifying it as free capacity",()=>{
    seedOrder("settled",7);mount();sql.exec("ALTER TABLE bull_x402_nonce_journal RENAME COLUMN funding_tx TO unavailable");
    expect(()=>activeBullSharedSlots(sql,seller)).toThrow(/no such column/);
    expect(()=>bullOrderCapacityHeld(sql,"settled")).toThrow(/no such column/);
  });
});
