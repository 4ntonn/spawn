import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BullObservationQueue } from "../src/external-work/bull-observation-queue.ts";
import { BullOriginalRecoverySource, runBullOriginalObservation } from "../src/external-work/bull-original-recovery.ts";
import { BullProviderRateLimited } from "../src/external-work/bull-provider-rate.ts";
import { BullRecoveryRuntime, bullWatchReadiness } from "../src/external-work/bull-recovery-runtime.ts";

function fixture(run, policy = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bull-sweep-")), connections = [];
  function open() {
    const db = new DatabaseSync(join(dir, "orders.db"));
    connections.push(db);
    db.exec("CREATE TABLE IF NOT EXISTS bull_funded_orders(order_id TEXT PRIMARY KEY,chain TEXT NOT NULL,funding_tx TEXT,agreement_id TEXT,terminal_tx TEXT,body TEXT NOT NULL)");
    const sql = { exec: (q, ...p) => db.prepare(q).all(...p) };
    const tx = fn => {
      db.exec("BEGIN IMMEDIATE");
      try { const r = fn(); db.exec("COMMIT"); return r; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    };
    const queue = new BullObservationQueue(sql, tx, {spacingMs:10, leaseMs:50, retryMs:20, maxPending:3, maxPendingPerRoom:1, ...policy});
    const orders = { read: id => {
      const row = db.prepare("SELECT body FROM bull_funded_orders WHERE order_id=?").get(id);
      return row ? JSON.parse(row.body) : null;
    }};
    const source = new BullOriginalRecoverySource(sql, orders, o => o.canonicalRoom);
    const put = (id, room, fields = {}, indexedAgreement = null) => {
      const body = { terms: { order_id: id, chain:"base" }, funding_tx: "original-"+id, status: "funding_submitted", settlement_check:null, terminal:null, canonicalRoom:room, ...fields };
      db.prepare("INSERT OR REPLACE INTO bull_funded_orders VALUES(?,?,?,?,?,?)").run(id, "base", body.funding_tx, indexedAgreement, null, JSON.stringify(body));
    };
    return {sql, queue, source, put, orders, sweep:(now, limit = 10) => queue.sweep(source.page.bind(source), now, limit)};
  }
  return Promise.resolve().then(() => run(open)).finally(() => { connections.forEach(db => db.close()); rmSync(dir,{recursive:true,force:true}); });
}

test("persisted cursor cannot skip a globally blocked original, while room-full advances to other rooms", () => fixture(async open => {
  let a = open();
  a.put("a", "busy"); a.put("b", "busy"); a.put("c", "other"); a.put("d", "third"); a.put("e", "fourth");
  assert.deepEqual(a.sweep(0), {examined:4,queued:3,coalesced:0,inactive:0,terminal:0,unbound:0,corrupt:0,roomFull:1,deferred:0,globalFull:true,wrapped:false});
  const seen = [];
  const read = async (id, current) => { assert.ok(current()); seen.push(id); return "checked"; };
  assert.equal(await runBullOriginalObservation(a.queue,a.source,read,()=>0),"checked");
  a = open();
  assert.equal(a.sweep(1).queued,1);
  assert.equal(a.queue.stats(1).pending,3);
  for(const now of [10,20,30]) assert.equal(await runBullOriginalObservation(a.queue,a.source,read,()=>now),"checked");
  assert.deepEqual(seen,["a","c","d","e"]);
  assert.equal(a.queue.wake("a","busy",40),"full"); // late callback cannot jump ahead of deferred b
  assert.equal(a.sweep(40).deferred,1);
  assert.equal(await runBullOriginalObservation(a.queue,a.source,read,()=>40),"checked");
  assert.equal(seen.at(-1),"b");
  for(const id of ["a","b","c","d","e"]) assert.ok(a.orders.read(id));
}));

test("source reports unsubmitted and unbound originals and does not mistake deferred credit for terminal transfer", () => fixture(async open => {
  const a = open();
  a.put("a", "r", {funding_tx:null,status:"funding_intent"});
  a.put("b", null);
  a.put("c", "r", {status:"released",lock:{agreement_id:"9",transaction_hash:"original-c"},terminal:{kind:"release",agreement_id:"9",transaction_hash:"settled-c"},settlement_check:"confirmed"});
  a.put("d", "r", {status:"settlement_intent",deferred_credit:{receipt:{}},settlement_check:"credit_unclaimed"});
  const result = a.sweep(0);
  assert.deepEqual(result,{examined:4,queued:1,coalesced:0,inactive:1,terminal:1,unbound:1,corrupt:0,roomFull:0,deferred:0,globalFull:false,wrapped:true});
  const originals = ["a","b","c","d"].map(a.orders.read);
  assert.equal(await runBullOriginalObservation(a.queue,a.source,async id => { assert.equal(id,"d"); return "checked"; },()=>0),"checked");
  assert.deepEqual(["a","b","c","d"].map(a.orders.read),originals);
  assert.equal(a.sweep(10).queued,1); // still unresolved despite checked wake
}));

test("periodic rescan does not dirty an active lease, but an actual duplicate hint does", () => fixture(async open => {
  const a = open(); a.put("a","r"); a.sweep(0);
  const lease = a.queue.claim(0);
  assert.equal(a.sweep(1).coalesced,1);
  assert.equal(a.queue.finish(lease,2,{kind:"observed"}),true);
  assert.equal(a.queue.stats(2).pending,0);
  a.sweep(10);
  const next = a.queue.claim(10);
  assert.equal(a.queue.wake("a","r",11),"coalesced");
  assert.equal(a.queue.finish(next,12,{kind:"observed"}),true);
  assert.equal(a.queue.stats(12).pending,1);
}));

test("stale lease, changed binding and lost reply never acknowledge a replacement or call an unbound verifier", () => fixture(async open => {
  let a = open(); a.put("a","r"); a.sweep(0);
  let now = 0;
  let release;
  const pending = runBullOriginalObservation(a.queue,a.source,async (_id,current)=>{
    await new Promise(r=>{release=r;}); assert.equal(current(),false); return "checked";
  },()=>now);
  now=50; const b = open();
  assert.equal(await runBullOriginalObservation(b.queue,b.source,async()=>"checked",()=>now),"checked");
  release(); assert.equal(await pending,"stale");
  now=60; b.sweep(now); b.put("a","different-room");
  assert.equal(await runBullOriginalObservation(b.queue,b.source,async()=>{throw Error("must not observe");},()=>now),"binding_blocked");
  b.put("a","r"); now=80;
  await assert.rejects(runBullOriginalObservation(b.queue,b.source,async()=>{throw Error("lost reply");},()=>now),/lost reply/);
  a=open(); now=99; assert.equal(await runBullOriginalObservation(a.queue,a.source,async()=>"checked",()=>now),"idle");
  now=100; assert.equal(await runBullOriginalObservation(a.queue,a.source,async()=>"checked",()=>now),"checked");
}));

test("throttle preserves wake and delays other rooms through restart", () => fixture(async open => {
  const a=open();a.put("a","r1");a.put("b","r2");a.sweep(0);
  assert.equal(await runBullOriginalObservation(a.queue,a.source,async()=>{throw new BullProviderRateLimited(100);},()=>0),"throttled");
  const b=open();
  assert.equal(await runBullOriginalObservation(b.queue,b.source,async()=>"checked",()=>99),"idle");
  assert.equal(await runBullOriginalObservation(b.queue,b.source,async id=>{assert.equal(id,"b");return "checked";},()=>100),"checked");
  assert.equal(b.queue.stats(100).pending,1);
}));

for (const sameRoom of [true, false]) {
  test(`ordinary verifier failures yield ${sameRoom ? "room" : "global"} admission while retaining the failed original`, () => fixture(async open => {
    let a = open();
    a.put("a", "r1"); a.put("b", sameRoom ? "r1" : "r2");
    const originals = ["a", "b"].map(a.orders.read);
    const seen = [], failure = new Error("original a provider unavailable");
    for (let tick = 0; tick < 12; tick++) {
      const now = tick * 50;
      if (tick === 2) a = open();
      a.sweep(now);
      try {
        await runBullOriginalObservation(a.queue, a.source, async id => {
          seen.push(id);
          if (id === "a") throw failure;
          return "checked";
        }, () => now);
      } catch (error) {
        assert.equal(error, failure, "preserve the original verifier failure");
      }
      assert.ok(a.queue.stats(now).pending <= (sameRoom ? 2 : 1));
    }
    assert.ok(seen.includes("b"), `observed ${seen.join(",")}; b starved`);
    assert.ok(seen.filter(id => id === "a").length >= 2, "failed original lost its retry");
    assert.deepEqual(["a", "b"].map(a.orders.read), originals);
  }, { maxPending: sameRoom ? 2 : 1, maxPendingPerRoom: 1 }));

  test(`expired verifier failures yield ${sameRoom ? "room" : "global"} admission`, () => fixture(async open => {
    let a = open(), now = 0;
    a.put("a", "r1"); a.put("b", sameRoom ? "r1" : "r2");
    const originals = ["a", "b"].map(a.orders.read);
    const seen = [], failure = new Error("verifier timed out after lease expiry");
    for (let tick = 0; tick < 12; tick++) {
      if (tick === 2) a = open();
      a.sweep(now);
      try {
        await runBullOriginalObservation(a.queue, a.source, async id => {
          seen.push(id);
          if (id === "a") { now += 50; throw failure; }
          return "checked";
        }, () => now);
      } catch (error) {
        assert.equal(error, failure);
      }
      now += 10;
    }
    assert.ok(seen.includes("b"), `observed ${seen.join(",")}; b starved`);
    assert.ok(seen.filter(id => id === "a").length >= 2, "expired original lost its retry");
    assert.deepEqual(["a", "b"].map(a.orders.read), originals);
  }, { maxPending: sameRoom ? 2 : 1, maxPendingPerRoom: 1 }));
}

test("a worker lost without a reply yields its expired slot to the reserved original after reopen", () => fixture(async open => {
  let a = open(); a.put("a", "r"); a.put("b", "r"); a.sweep(0);
  const lost = a.queue.claim(0);
  assert.equal(lost.orderId, "a");
  a = open();
  const seen = [];
  for (const now of [50, 60, 70, 80]) {
    a.sweep(now);
    await runBullOriginalObservation(a.queue, a.source, async id => { seen.push(id); return "checked"; }, () => now);
  }
  assert.equal(seen[0], "b", "the expired original must yield the reserved admission first");
  assert.ok(seen.includes("a"), "the lost wake must remain recoverable");
  assert.equal(a.queue.finish(lost, 80, { kind: "observed" }), false);
  assert.equal(a.orders.read("a").terminal, null);
}));

test("late verifier failure cannot reset a newer lease for the same original", () => fixture(async open => {
  const a = open(); a.put("a", "r"); a.sweep(0);
  let now = 0, reject;
  const failure = new Error("late failed observation");
  const old = runBullOriginalObservation(a.queue, a.source, () => new Promise((_, r) => { reject = r; }), () => now);
  now = 50;
  const b = open(), next = b.queue.claim(now);
  assert.equal(next.orderId, "a");
  reject(failure);
  await assert.rejects(old, error => error === failure);
  assert.equal(b.queue.current(next, now), true);
  assert.equal(b.queue.finish(next, now, { kind: "observed" }), true);
  assert.equal(b.queue.stats(now).pending, 0);
  assert.equal(b.queue.parkedStats(now).pending, 0);
}));

test("invalid source page rolls back both cursor and queue; exact recovery page survives retry", () => fixture(open => {
  const a=open();a.put("a","r1");a.put("b","r2");
  assert.throws(()=>a.queue.sweep(()=>[{orderId:"b",disposition:"eligible",roomId:"r2"},{orderId:"a",disposition:"eligible",roomId:"r1"}],0,2),/out of order/);
  assert.equal(a.queue.stats(0).pending,0);
  assert.throws(()=>a.queue.sweep(()=>[{orderId:"a",disposition:"eligible",roomId:"r1"},{orderId:"b",disposition:"eligible",roomId:""}],0,2),/Missing canonical/);
  assert.equal(a.queue.stats(0).pending,0);
  assert.equal(open().sweep(0,2).queued,2);
}));


test("bounded scans cover every room and rotate busy-room originals even while every original stays unresolved", () => fixture(async open => {
  let a=open();
  for(let i=0;i<5;i++) a.put("busy-"+i,"busy");
  for(let i=0;i<99;i++) a.put("other-"+String(i).padStart(2,"0"),"room-"+i);
  const seen=new Set(), roomSet=new Set();
  for(let tick=0;tick<600 && seen.size<104;tick++) {
    if(tick===50) a=open();
    const now=tick*10;
    a.sweep(now,25);
    const result=await runBullOriginalObservation(a.queue,a.source,async id=>{
      seen.add(id);roomSet.add(a.orders.read(id).canonicalRoom);return "checked";
    },()=>now);
    assert.ok(result==="checked" || result==="idle");
    assert.ok(a.queue.stats(now).pending<=8);
  }
  assert.equal(seen.size,104);
  assert.equal(roomSet.size,100);
}, {maxPending:8}));


test("a known corrupt original is counted and retained; unrelated infrastructure failure rolls back", () => fixture(open => {
  const a=open();a.put("a","r1");a.put("b","r2");
  const source=a.source;
  const broken = new BullOriginalRecoverySource({exec:()=>[{order_id:"a"},{order_id:"b"}]}, {read:id=>{
    if(id==="a") throw Object.assign(Error("corrupt"),{code:"BULL_ORDER_CORRUPT"});
    return a.orders.read(id);
  }}, o=>o.canonicalRoom);
  assert.equal(a.queue.sweep(broken.page.bind(broken),0,2).corrupt,1);
  assert.equal(a.queue.stats(0).pending,1);
  assert.ok(a.orders.read("a"));
  assert.equal(a.sweep(0,2).wrapped,true);
  assert.throws(()=>a.queue.sweep(()=>{throw Error("storage down");},0,2),/storage down/);
  assert.equal(a.queue.sweep(source.page.bind(source),0,2).queued,1);
}));

test("globally blocked original gets a freed slot despite repeat hints before every sweep", () => fixture(async open => {
  let a=open(); a.put("a","r1"); a.put("b","r2"); a.put("c","r3");
  assert.equal(a.sweep(0).globalFull,true);
  const seen=[];
  for(let tick=0;tick<12;tick++) {
    const now=tick*10;
    if(tick===2) a=open();
    const lease=a.queue.claim(now);
    if(lease) {
      seen.push(lease.orderId);
      assert.equal(a.queue.finish(lease,now+1,{kind:"observed"}),true);
      a.queue.wake(lease.orderId,lease.roomId,now+1);
    }
    a.sweep(now+2);
  }
  assert.ok(seen.includes("c"),`observed ${seen.join(",")}; c starved`);
}, {maxPending:2,maxPendingPerRoom:1}));

test("dirty successful leases yield to a deferred original in the same room and retain their follow-up", () => fixture(async open => {
  let a=open(); a.put("a","r"); a.put("b","r");
  assert.equal(a.sweep(0).roomFull,1);
  const seen=[];
  for(let tick=0;tick<12;tick++) {
    const now=tick*10;
    if(tick===2) a=open();
    const lease=a.queue.claim(now);
    if(lease) {
      seen.push(lease.orderId);
      a.queue.wake(lease.orderId,lease.roomId,now+1);
      assert.equal(a.queue.finish(lease,now+2,{kind:"observed"}),true);
    }
    a.sweep(now+3);
  }
  assert.ok(seen.includes("b"),`observed ${seen.join(",")}; b starved`);
  assert.ok(seen.filter(id=>id==="a").length>=2,"a's follow-up lost");
}, {maxPending:2,maxPendingPerRoom:1}));

test("parked dirty wake survives reopen, keeps original age, and cannot steal the deferred slot", () => fixture(async open => {
  let a=open(); a.put("a","r"); a.put("b","r");
  a.sweep(0);
  const lease=a.queue.claim(0);
  a.queue.wake("a","r",1);
  assert.equal(a.queue.finish(lease,2,{kind:"observed"}),true);
  assert.equal(a.queue.stats(2).pending,0);
  a=open();
  assert.deepEqual(a.queue.parkedStats(10),{pending:1,oldestWakeAgeMs:10,rooms:[{roomId:"r",pending:1,oldestWakeAgeMs:10}]});
  assert.equal(a.queue.wake("a","r",10),"coalesced");
  assert.equal(a.queue.stats(10).pending,0);
  a.sweep(10);
  const b=a.queue.claim(10);
  assert.equal(b.orderId,"b");
  assert.equal(a.queue.finish(b,11,{kind:"observed"}),true);
  a.sweep(20);
  assert.equal(a.queue.stats(20).oldestWakeAgeMs,20);
  assert.equal(a.queue.parkedStats(20).pending,0);
  const next=a.queue.claim(20);
  assert.equal(next.orderId,"a");
  assert.notEqual(next.generation,lease.generation);
  assert.equal(a.queue.finish(lease,21,{kind:"observed"}),false);
}));

test("retrying original yields globally reserved capacity without losing backoff", () => fixture(async open => {
  let a=open();a.put("a","r1");a.put("b","r2");
  assert.equal(a.sweep(0).globalFull,true);
  const original=a.queue.claim(0);
  assert.equal(a.queue.finish(original,1,{kind:"retry"}),true);
  a=open();
  assert.equal(a.queue.parkedStats(10).pending,1);
  assert.equal(a.queue.wake("a","r1",10),"coalesced");
  a.sweep(10);
  const b=a.queue.claim(10);assert.equal(b.orderId,"b");
  a.queue.finish(b,11,{kind:"observed"});
  a.sweep(20);
  assert.equal(a.queue.parkedStats(20).pending,1);
  const again=a.queue.claim(20);
  if(again){assert.equal(again.orderId,"b");a.queue.finish(again,21,{kind:"observed"});}
  a.sweep(30);
  assert.equal(a.queue.claim(30).orderId,"a");
  assert.equal(a.queue.stats(30).oldestWakeAgeMs,30);
}, {maxPending:1,maxPendingPerRoom:1}));

test("new earlier original and repeated hints cannot bypass persisted global reservation", () => fixture(async open => {
  let a=open(); a.put("a","r1");a.put("c","r3");
  assert.equal(a.sweep(0).globalFull,true);
  a=open();a.put("b","r2");
  const old=a.queue.claim(0);a.queue.finish(old,1,{kind:"observed"});
  assert.equal(a.queue.wake("b","r2",1),"full");
  a.sweep(2);
  assert.equal(a.queue.claim(10).orderId,"c");
}, {maxPending:1,maxPendingPerRoom:1}));

test("100-room sustained hints and bounded scans serve all unresolved originals without exceeding active capacity", () => fixture(async open => {
  let a=open();
  for(let i=0;i<5;i++) a.put("busy-"+i,"busy");
  for(let i=0;i<99;i++) a.put("other-"+String(i).padStart(2,"0"),"room-"+i);
  const seen=new Set();
  for(let tick=0;tick<1500&&seen.size<104;tick++) {
    if(tick===50||tick===100) a=open();
    const now=tick*10;
    a.sweep(now,25);
    const lease=a.queue.claim(now);
    if(lease){
      seen.add(lease.orderId);
      a.queue.wake(lease.orderId,lease.roomId,now+1);
      assert.equal(a.queue.finish(lease,now+2,{kind:tick%7===0?"retry":"observed"}),true);
      a.queue.wake(lease.orderId,lease.roomId,now+3);
    }
    assert.ok(a.queue.stats(now+3).pending<=8);
    assert.ok(a.queue.parkedStats(now+3).pending<=104);
  }
  assert.equal(seen.size,104,`unseen: ${104-seen.size}`);
}, {maxPending:8,maxPendingPerRoom:1}));

const runtimePolicy = {sweepIntervalMs:100,pageIntervalMs:10,errorRetryMs:20,maxPage:10};
const controller = a => new BullRecoveryRuntime(a.sql,a.queue,a.source,runtimePolicy);
const hint = (agreementId,event="agreement.released",chain="base")=>({event,chain,agreementId});
const bound = (id,agreementId)=>({lock:{agreement_id:agreementId,transaction_hash:"original-"+id},status:"funded"});

test("untrusted callback resolves only an indexed canonical original; duplicates never settle it",()=>fixture(async open=>{
  const a=open();
  a.put("a","r",bound("a","7"),"7");
  a.put("b","r2",bound("b","9"),"8");
  a.put("c","r3",{},"10");
  const runtime=controller(a), arms=[];
  const arm=async at=>{arms.push(at);};
  await runtime.bootstrap(0,arm);
  for(const raw of [hint("8"),hint("10"),hint("99"),hint("7","agreement.released","arc"),hint("7","unknown"),{...hint("7"),roomId:"foreign"},hint("../7")])
    assert.equal(await runtime.hint(raw,0,arm),"ignored");
  assert.equal(await runtime.hint(hint("7"),0,arm),"queued");
  for(let i=0;i<20;i++) assert.equal(await runtime.hint(hint("7","agreement.refunded"),0,arm),"coalesced");
  assert.equal(a.queue.stats(0).pending,1);
  assert.equal(a.orders.read("a").status,"funded");
  assert.equal(a.orders.read("a").terminal,null);
  assert.equal(arms[0],0);
}));

test("alarm sweeps recover missed/expired watcher hints and persist the next sweep through reopen",()=>fixture(async open=>{
  let a=open();a.put("a","r",bound("a","7"),"7");
  let now=0, runtime=controller(a), calls=0, arms=[];
  const arm=async at=>{arms.push(at);};
  const read=async(id,current)=>{assert.equal(id,"a");assert.ok(current());calls++;return "checked";};
  await runtime.bootstrap(now,arm);
  assert.equal((await runtime.tick(()=>now,arm,read)).result,"checked");
  assert.equal(calls,1);
  assert.equal(runtime.nextWakeAt(1),100);
  a=open();runtime=controller(a);now=20;
  const beforeIdle = arms.length;
  const idle=await runtime.tick(()=>now,arm,read);
  assert.equal(idle.sweep,null);assert.equal(idle.result,"idle");assert.equal(calls,1);
  assert.deepEqual(arms.slice(beforeIdle),[100]);
  now=100;await runtime.tick(()=>now,arm,read);assert.equal(calls,2);
  assert.ok(arms.includes(20));assert.ok(arms.includes(50));
}));

test("corrupt or missing Bull recovery sweep deadline is a domain error, not NaN",()=>fixture(async open=>{
  const a=open(); const runtime=controller(a);
  await runtime.bootstrap(0,async()=>{});
  a.sql.exec("UPDATE bull_obs_runtime SET next_sweep_at='abc' WHERE id=1");
  assert.throws(()=>runtime.nextWakeAt(0),error=>error.code==="BULL_OBS_RUNTIME_CORRUPT");
  a.sql.exec("DELETE FROM bull_obs_runtime WHERE id=1");
  assert.throws(()=>runtime.nextWakeAt(0),error=>error.code==="BULL_OBS_RUNTIME_CORRUPT");
}));

test("full queue hint is recovered by recurring sweep; missing provider callback cannot erase another room",()=>fixture(async open=>{
  let a=open(); a.put("a","r1",bound("a","1"),"1");a.put("b","r2",bound("b","2"),"2");
  let runtime=controller(a), now=0;
  const arm=async()=>{}, seen=[];
  const read=async(id)=>{seen.push(id);return "checked";};
  assert.equal(await runtime.hint(hint("1"),now,arm),"queued");
  assert.equal(await runtime.hint(hint("2"),now,arm),"full");
  await runtime.tick(()=>now,arm,read);
  a=open();runtime=controller(a);now=10;
  await runtime.tick(()=>now,arm,read);
  assert.deepEqual(seen,["a","b"]);
},{maxPending:1,maxPendingPerRoom:1}));

test("failed verifier leaves original wake recoverable at its retry deadline after restart and does not swallow errors",()=>fixture(async open=>{
  let a=open();a.put("a","r",bound("a","7"),"7");
  let now=0, runtime=controller(a), arms=[];
  const arm=async at=>{arms.push(at);};
  await assert.rejects(runtime.tick(()=>now,arm,async()=>{throw Error("provider offline");}),/provider offline/);
  assert.equal(a.queue.stats(0).pending,1);
  assert.equal(a.queue.nextWakeAt(1),20);
  assert.ok(arms.includes(20));
  a=open();runtime=controller(a);now=19;
  assert.equal((await runtime.tick(()=>now,arm,async()=>{throw Error("not yet");})).result,"idle");
  now=20;
  assert.equal((await runtime.tick(()=>now,arm,async()=> "checked")).result,"checked");
  assert.equal(a.orders.read("a").terminal,null);
}));

test("merged alarm deadlines recover all 100 rooms through contention, expired errors and restart",()=>fixture(async open=>{
  let a=open(), runtime=controller(a);
  const ids=[];
  for(let i=0;i<5;i++){const id="busy-"+i;ids.push(id);a.put(id,"busy");}
  for(let i=0;i<99;i++){const id="other-"+String(i).padStart(2,"0");ids.push(id);a.put(id,"room-"+i);}
  const originals=ids.map(a.orders.read), seen=new Set(), outage=new Error("delayed provider outage");
  let now=0, alarm=null, ticks=0;
  const arm=async at=>{alarm=alarm===null?at:Math.min(alarm,at);};
  await runtime.bootstrap(now,arm);
  while(seen.size<104 && ticks++<2000){
    assert.notEqual(alarm,null,"recovery alarm was lost");
    now=Math.max(now,alarm);alarm=null;
    if(ticks%50===0){a=open();runtime=controller(a);await runtime.bootstrap(now,arm);}
    try {
      await runtime.tick(()=>now,arm,async(id,current)=>{
        assert.ok(current());seen.add(id);
        a.queue.wake(id,a.orders.read(id).canonicalRoom,now);
        if(ticks%17===0){now+=50;throw outage;}
        return ticks%7===0?"retry":"checked";
      });
    } catch(error) { assert.equal(error,outage); }
    assert.ok(a.queue.stats(now).pending<=8);
  }
  assert.equal(seen.size,104);
  assert.deepEqual(ids.map(a.orders.read),originals);
},{maxPending:8,maxPendingPerRoom:1}));

test("overlapping alarm ticks preserve one live verifier and the next room's wake",()=>fixture(async open=>{
  const a=open();a.put("a","r1");a.put("b","r2");
  const runtime=controller(a), seen=[];
  let now=0,alarm=null,release,started;
  const began=new Promise(resolve=>{started=resolve;});
  const arm=async at=>{alarm=alarm===null?at:Math.min(alarm,at);};
  const pending=runtime.tick(()=>now,arm,async id=>{
    seen.push(id);started();await new Promise(resolve=>{release=resolve;});return "checked";
  });
  await began;
  const other=await controller(open()).tick(()=>now,arm,async id=>{seen.push(id);return "checked";});
  assert.equal(other.result,"idle");assert.deepEqual(seen,["a"]);
  release();await pending;
  now=10;alarm=null;
  const next=await runtime.tick(()=>now,arm,async id=>{seen.push(id);return "checked";});
  assert.equal(next.result,"checked");assert.deepEqual(seen,["a","b"]);
}));

test("alarm failure prevents provider dispatch; expired lease after asynchronous arm is not used",()=>fixture(async open=>{
  const a=open();a.put("a","r",bound("a","7"),"7");
  const runtime=controller(a);
  let calls=0, now=0, arms=0;
  await assert.rejects(runtime.tick(()=>now,async()=>{throw Error("alarm offline");},async()=>{calls++;return "checked";}),/alarm offline/);
  assert.equal(calls,0);
  const result=await runtime.tick(()=>now,async()=>{if(++arms===2)now=50;},async()=>{calls++;return "checked";});
  assert.equal(result.result,"stale");assert.equal(calls,0);
  assert.equal(a.queue.stats(now).pending,1);
}));

test("watch expiry and renewal are evidence-only readiness states",()=>{
  assert.equal(bullWatchReadiness(null,100,10),"unknown");
  assert.equal(bullWatchReadiness(100,100,10),"expired");
  assert.equal(bullWatchReadiness(110,100,10),"renewal_due");
  assert.equal(bullWatchReadiness(111,100,10),"active");
  assert.throws(()=>bullWatchReadiness(-1,100,10),/Invalid/);
});
