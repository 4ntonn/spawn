import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import { BullX402NonceJournal, type BullX402Offer } from "../src/external-work/bull-x402-nonce";
import { requireBaseBullCrossRailMount } from "../src/external-work/bull-cross-rail-lock";
import { terms } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const initial=terms.expires_at_seconds-300, nonce="nonce_admit_original_01";
const tx=(c:string)=>"0x"+c.repeat(64);
const candidate={agreement_id:"71",funding_transaction_hash:tx("a")};
const offer: BullX402Offer={
  request_id:"admit-original-1",buyer_installation:terms.buyer_installation,seller_installation:terms.seller_installation,
  payer:terms.payer,service_revision:terms.service_revision,request_digest:hash("exact service request"),
  issued_at_seconds:initial,expires_at_seconds:initial+60,
  requirements:{scheme:"bull-agreement",network:"eip155:8453",asset:terms.token,amount:terms.amount_micro,
    payTo:terms.payee,maxTimeoutSeconds:60,extra:{nonce,arbiter:terms.arbiter,windowSeconds:90,maxWindowSeconds:3600,resource:hash("resource")}},
};
const approvals={
  buyer:{role:"buyer" as const,owner_id:"buyer-owner",installation_id:terms.buyer_installation,wallet:terms.payer,order_digest:hash(terms),receipt_id:"buyer-approval"},
  seller:{role:"seller" as const,owner_id:"seller-owner",installation_id:terms.seller_installation,wallet:terms.payee,order_digest:hash(terms),receipt_id:"seller-approval"},
};
type Bound=ReturnType<BullX402NonceJournal["reserve"]>;
function qualified(bound:Bound){
  return {schema:"spawn.bull-x402-qualified-admission.v1",offer_digest:bound.offer_digest,
    reservation_id:bound.reservation_id,agreement_id:bound.candidate!.agreement_id,
    funding_transaction_hash:bound.candidate!.funding_transaction_hash,
    approved_plan_digest:hash("approved plan fixture"),lock_observation_digest:hash("lock proof fixture"),
    commitment_evidence_digest:hash("independent commitment fixture"),chain_qualification_digest:hash("independent chain fixture"),
    service_scope_evidence_digest:hash("approved service fixture"),fee_authority_digest:hash("fee disposition fixture"),
    mount_audit_digest:hash("mount audit fixture"),verified_at_seconds:initial,
    valid_until_seconds:initial+50,window_ends_at_seconds:initial+90,agreement_expires_at_seconds:initial+300};
}
const auth={allows:()=>true,admits:()=>true};
// Only host verifier/authority and queue adapter are fixtures. Real journal,
// cross-rail funded-order store and SQLite commit/rollback are exercised.
// The positive proof fixture is not actual chain or production authorization.
function admit(j:BullX402NonceJournal,n:string,a:typeof auth,verify:()=>Promise<unknown>,enqueue:(id:string)=>string){
  const fn=Reflect.get(j,"admitWork");
  expect(fn).toBeTypeOf("function");
  return fn.call(j,n,a,verify,enqueue) as Promise<{
    replay:boolean;status:string;authorized_to_serve:boolean;authorized_to_spend:boolean;
    admission:{job_id:string;consumed_at_seconds:number;proof:{reservation_id:string;funding_transaction_hash:string};admission_digest:string};
  }>;
}
describe("durable x402 admission boundary, host-qualified proof fixtures only",()=>{
  let dir:string,sql:TestSql,journal:BullX402NonceJournal,orders:BullFundedOrderStore,now:number;
  function open(withOrders=true){
    const s=new TestSql();s.db.close();s.db=new DatabaseSync(join(dir,"admission.sqlite"));
    const atomic=<T>(fn:()=>T)=>s.transaction(fn);
    const j=new BullX402NonceJournal(s,atomic,()=>now*1000);
    const o=withOrders?new BullFundedOrderStore(s,atomic,()=>now*1000):null;
    s.exec("CREATE TABLE IF NOT EXISTS host_fixture_jobs(id TEXT PRIMARY KEY NOT NULL)");
    return {sql:s,journal:j,orders:o};
  }
  const count=(s=sql)=>Number(s.db.prepare("SELECT COUNT(*) AS n FROM host_fixture_jobs").get()!.n);
  const enqueue=(s=sql)=>(id:string)=>{s.exec("INSERT INTO host_fixture_jobs(id) VALUES(?)",id);return id;};
  function bind(){
    const issued=journal.issue(offer,auth);
    return journal.reserve({nonce,offer_digest:issued.offer_digest,candidate},auth);
  }
  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),"bull-x402-admit-"));now=initial;
    const f=open();sql=f.sql;journal=f.journal;orders=f.orders!;
    orders.reserve(terms,approvals);expect(requireBaseBullCrossRailMount(sql).indexAudit).toBe("passed");
  });
  afterEach(()=>{try{sql.db.close();}catch{}rmSync(dir,{recursive:true,force:true});});
  it("commits one original and job across competing verifiers, reopen, and expired replay",async()=>{
    const bound=bind(),proof=qualified(bound),other=open();
    let release!:()=>void,entered!:()=>void;
    const wait=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
    try{
      const pending=admit(journal,nonce,auth,async()=>{entered();await wait;return proof;},enqueue());
      await started;
      const first=await admit(other.journal,nonce,auth,async()=>proof,enqueue(other.sql));
      expect(first).toMatchObject({replay:false,status:"original_consumed",authorized_to_serve:false,authorized_to_spend:false,
        admission:{consumed_at_seconds:initial,proof:{reservation_id:bound.reservation_id,funding_transaction_hash:candidate.funding_transaction_hash}}});
      release();const replay=await pending;
      expect(replay).toMatchObject({replay:true,admission:first.admission});
      expect(count()).toBe(1);
      expect(sql.db.prepare("SELECT id FROM host_fixture_jobs").get()).toMatchObject({id:first.admission.job_id});
      other.sql.db.close();sql.db.close();now=initial+1000;
      const restarted=open();sql=restarted.sql;journal=restarted.journal;
      const recovered=await admit(journal,nonce,auth,async()=>{throw Error("must not reverify consumed original");},()=>{throw Error("must not enqueue twice");});
      expect(recovered).toMatchObject({replay:true,admission:first.admission,authorized_to_serve:false});
      expect(journal.read(nonce,auth)).toMatchObject({candidate,status:"original_consumed",admission:first.admission});
      expect(count()).toBe(1);
    }finally{release();try{other.sql.db.close();}catch{}}
  });
  it("never consumes an unqualified or substituted proof",async()=>{
    const bound=bind(),proof=qualified(bound);
    for(const p of [null,{...proof,schema:"spawn.bull-x402-lock-observation.v1"},
      {...proof,offer_digest:hash("wrong offer")},{...proof,reservation_id:hash("wrong reservation")},
      {...proof,agreement_id:"72"},{...proof,funding_transaction_hash:tx("b")},
      {...proof,verified_at_seconds:initial+1},{...proof,valid_until_seconds:initial},
      {...proof,valid_until_seconds:initial+61},{...proof,window_ends_at_seconds:initial+10},
      {...proof,commitment_evidence_digest:undefined}]){
      await expect(admit(journal,nonce,auth,async()=>p,enqueue())).rejects.toThrow();
      expect(count()).toBe(0);expect(journal.read(nonce,auth)).toMatchObject({candidate,status:"original_candidate_held"});
    }
  });
  it("rolls back the original consumption and the actual queue write on failed enqueue",async()=>{
    const proof=qualified(bind());
    await expect(admit(journal,nonce,auth,async()=>proof,id=>{enqueue()(id);throw Error("lost enqueue");})).rejects.toMatchObject({code:"BULL_X402_ORIGINAL_JOB_REQUIRED",status:409});
    expect(count()).toBe(0);expect(journal.read(nonce,auth)?.status).toBe("original_candidate_held");
    const result=await admit(journal,nonce,auth,async()=>proof,enqueue());
    expect(result.replay).toBe(false);expect(count()).toBe(1);
  });
  it("rechecks current admission scope and expiry after asynchronous verification",async()=>{
    const proof=qualified(bind());let permitted=true;
    const revocable={allows:()=>true,admits:()=>permitted};
    await expect(admit(journal,nonce,revocable,async()=>{permitted=false;return proof;},enqueue())).rejects.toThrow();
    expect(count()).toBe(0);
    await expect(admit(journal,nonce,auth,async()=>{now=initial+51;return proof;},enqueue())).rejects.toThrow();
    expect(count()).toBe(0);expect(journal.read(nonce,auth)?.status).toBe("original_candidate_held");
  });
  it("requires co-located shared authority and rechecks a late legacy collision",async()=>{
    const proof=qualified(bind());
    // A historical conflicting order cannot be selected as a winner. Insert
    // the retained indexed lock as a legacy collision during the await.
    await expect(admit(journal,nonce,auth,async()=>{
      sql.exec("UPDATE bull_funded_orders SET funding_tx=? WHERE order_id=?",candidate.funding_transaction_hash,terms.order_id);
      return proof;
    },enqueue())).rejects.toThrow("BULL_CROSS_RAIL_ORIGINAL_LOCK_CONFLICT");
    expect(count()).toBe(0);
    expect(sql.db.prepare("SELECT funding_tx FROM bull_x402_nonce_journal WHERE nonce=?").get(nonce)).toMatchObject({funding_tx:candidate.funding_transaction_hash});
    expect(sql.db.prepare("SELECT funding_tx FROM bull_funded_orders WHERE order_id=?").get(terms.order_id)).toMatchObject({funding_tx:candidate.funding_transaction_hash});
    sql.exec("DROP TABLE bull_funded_orders");
    await expect(admit(journal,nonce,auth,async()=>proof,enqueue())).rejects.toThrow("BULL_CROSS_RAIL_SHARED_STORAGE_REQUIRED");
    expect(count()).toBe(0);
  });
  it("retains legacy reservation on schema upgrade and detects a corrupt consumed record",async()=>{
    const bound=bind();
    // Simulate the exact previous nonce table (all original columns retained).
    sql.exec("ALTER TABLE bull_x402_nonce_journal DROP COLUMN admission");
    sql.db.close();const f=open();sql=f.sql;journal=f.journal;
    expect(journal.read(nonce,auth)).toMatchObject({candidate,status:"original_candidate_held"});
    await admit(journal,nonce,auth,async()=>qualified(bound),enqueue());
    sql.exec("UPDATE bull_x402_nonce_journal SET admission='{}' WHERE nonce=?",nonce);
    expect(()=>journal.read(nonce,auth)).toThrow("BULL_X402_JOURNAL_CORRUPT");
    await expect(admit(journal,nonce,auth,async()=>qualified(bound),enqueue())).rejects.toThrow();
    expect(count()).toBe(1);
  });
});
