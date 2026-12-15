import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BullProviderRateGate, BullProviderRateLimited, bullProviderFetch, bullRetryAt } from "../src/external-work/bull-provider-rate.ts";
import { BullObservationQueue } from "../src/external-work/bull-observation-queue.ts";

const template = "https://www.bull.family/api/v1/templates";
const agreement = "https://www.bull.family/api/v1/agreements";
const post = { method: "POST", body: "{}" };
function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), "bull-rate-"));
  const connections = [];
  function open(plannerPolicy) {
    const db = new DatabaseSync(join(dir, "gate.db"));
    connections.push(db);
    const sql = { exec: (q, ...p) => db.prepare(q).all(...p) };
    const tx = fn => {
      db.exec("BEGIN IMMEDIATE");
      try { const result = fn(); db.exec("COMMIT"); return result; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    };
    return { gate: new BullProviderRateGate(sql, tx, plannerPolicy), queue: new BullObservationQueue(sql, tx, { spacingMs: 30_001, leaseMs: 1000, retryMs: 1000, maxPending: 300, maxPendingPerRoom: 100 }) };
  }
  return Promise.resolve().then(() => run(open)).finally(() => { connections.forEach(db => db.close()); rmSync(dir, { recursive: true, force: true }); });
}
const blockedAt = n => e => e instanceof BullProviderRateLimited && e.retryAtMs === n;

test("planner endpoints share one durable bucket: 30 dispatches within an hour", () => fixture(async open => {
  let now = 0, calls = 0;
  const send = async (_url, init) => { calls++; assert.equal(init.redirect, "manual"); assert.equal(init.credentials, "omit"); return Response.json({ quote: true }); };
  let a = bullProviderFetch(open().gate, () => now, send);
  const b = bullProviderFetch(open().gate, () => now, send);
  await a(template, post);
  await assert.rejects(b(agreement, post), blockedAt(120001));
  await b(agreement + "/7?chain=base"); // independent read bucket
  for (let i = 1; i < 30; i++) {
    now = i * 120001;
    if (i === 10) a = bullProviderFetch(open().gate, () => now, send);
    await a(i % 2 ? template : agreement, post);
  }
  now = 3_600_000;
  await assert.rejects(b(template, post), blockedAt(3_600_030));
  assert.equal(calls, 31); // 30 quotes + 1 read
  now = 3_600_030; await b(agreement, post); assert.equal(calls, 32);
}));

test("429 cooldown is shared and survives reopen; lost transport reply also consumes an attempt", () => fixture(async open => {
  let now = 0, calls = 0;
  const a = bullProviderFetch(open().gate, () => now, async () => { calls++; return new Response(null, { status: 429, headers: { "retry-after": "600" } }); });
  await assert.rejects(a(template, post), blockedAt(600000));
  now = 599999;
  const b = bullProviderFetch(open().gate, () => now, async () => { calls++; throw new Error("timeout"); });
  await assert.rejects(b(agreement, post), blockedAt(600000));
  now = 600000; await assert.rejects(b(agreement, post), /timeout/);
  await assert.rejects(a(template, post), blockedAt(720001));
  assert.equal(calls, 2);
}));

test("Retry-After handles seconds, HTTP date, missing/invalid and enormous values", () => {
  const now = Date.parse("Fri, 04 Dec 2026 10:00:00 GMT");
  assert.equal(bullRetryAt("60", now), now + 60000);
  assert.equal(bullRetryAt("Fri, 04 Dec 2026 10:05:00 GMT", now), now + 300000);
  assert.equal(bullRetryAt("  Fri, 04 Dec 2026 10:05:00 GMT  ", now), now + 300000);
  assert.equal(bullRetryAt("Fri, 04 Dec 2026 09:00:00 GMT", now), now);
  assert.equal(bullRetryAt(null, now), now + 3600000);
  assert.equal(bullRetryAt("-1", now), now + 3600000);
  // Only SP/HTAB is HTTP optional whitespace (RFC 9110 section 5.6.3):
  // trim() also strips VT/FF/NBSP/BOM, so a malformed "\v0" read as a
  // zero-second wait and erased the cooldown instead of falling back.
  for (const header of ["\v0", "\f0", "\u00a00", "\ufeff0", "0\v", "\vFri, 04 Dec 2026 09:00:00 GMT"])
    assert.equal(bullRetryAt(header, now), now + 3600000, JSON.stringify(header));
  assert.equal(bullRetryAt("\t60\t", now), now + 60000);
  assert.equal(bullRetryAt("9".repeat(400), now), Number.MAX_SAFE_INTEGER);
});

test("Retry-After accepts the obsolete RFC 850 and asctime HTTP-date forms", () => {
  const now = Date.parse("Fri, 04 Dec 2026 10:00:00 GMT");
  // RFC 9110 section 5.6.7: recipients must parse all three HTTP-date forms.
  assert.equal(bullRetryAt("Friday, 04-Dec-26 10:05:00 GMT", now), now + 300000);
  assert.equal(bullRetryAt("Fri Dec  4 10:05:00 2026", now), now + 300000);
  assert.equal(bullRetryAt("Friday, 04-Dec-26 09:00:00 GMT", now), now);
  // A weekday that does not match the date, and a rolled-over day, stay invalid.
  assert.equal(bullRetryAt("Saturday, 04-Dec-26 10:05:00 GMT", now), now + 3600000);
  assert.equal(bullRetryAt("Fri Dec 32 10:05:00 2026", now), now + 3600000);
});

test("late 429 never shortens an existing cooldown; no arbitrary or signed-operation requests", () => fixture(async open => {
  let now = 0, calls = 0;
  const { gate } = open();
  let resolve;
  const delayed = bullProviderFetch(gate, () => now, () => { calls++; return new Promise(r => { resolve = r; }); });
  const pending = delayed(template, post);
  now = 120001;
  const b = bullProviderFetch(open().gate, () => now, async () => { calls++; return new Response(null, {status:429, headers:{"retry-after":"800"}}); });
  await assert.rejects(b(template, post), blockedAt(920001));
  now = 120002; resolve(new Response(null, {status:429, headers:{"retry-after":"1"}}));
  await assert.rejects(pending, blockedAt(920001));
  for (const [url, init] of [["https://example.com", post],[agreement+"/watch",post],[agreement+"/7?chain=base&other=1",{}],[agreement+"/7?chain=base",post],[agreement+"/7%2Fwatch?chain=base",{}],[template,{...post,headers:{authorization:"test"}}]]) await assert.rejects(b(url,init), /Unsupported/);
  assert.equal(calls, 2);
}));

test("100-room deterministic provider outage, 429, duplicate wakes and restart retain all 199 originals", () => fixture(async open => {
  let now = 0, {queue, gate} = open(), calls = 0;
  const requests = [], completed = new Set(), rooms = new Set();
  const send = async url => {
    requests.push(now); calls++;
    if (calls === 1) throw new Error("outage");
    if (calls === 25) return new Response(null,{status:429, headers:{"retry-after":"90"}});
    return Response.json({ observed: new URL(url).pathname });
  };
  let read = bullProviderFetch(gate, () => now, send);
  for (let i = 1; i <= 100; i++) queue.wake(String(i), "busy", 0);
  for (let i = 101; i <= 199; i++) queue.wake(String(i), `room-${i}`, 0);
  assert.equal(queue.wake("101", "room-101", 0), "coalesced");
  for (let tick = 0; tick < 220 && completed.size < 199; tick++) {
    if (tick === 42) { ({queue, gate} = open()); read = bullProviderFetch(gate, () => now, send); }
    const lease = queue.claim(now);
    if (lease) {
      try {
        const response = await read(agreement + "/" + lease.orderId + "?chain=base");
        assert.equal(response.status, 200);
        assert.equal((await response.json()).observed, "/api/v1/agreements/" + lease.orderId);
        assert.ok(!completed.has(lease.orderId));
        completed.add(lease.orderId); rooms.add(lease.roomId);
        assert.ok(queue.finish(lease, now + 1, {kind:"observed"}));
      } catch (e) {
        if (e instanceof BullProviderRateLimited) assert.ok(queue.finish(lease, now + 1, {kind:"throttled", retryAfterMs: Math.max(0,e.retryAtMs - now - 1)}));
        else if (e.message === "outage") assert.ok(queue.finish(lease,now + 1,{kind:"retry"}));
        else throw e;
      }
    }
    now += 30_001;
  }
  assert.equal(completed.size,199);
  assert.equal(rooms.size,100);
  assert.equal(queue.stats(now).pending,0);
  assert.equal(calls,201);
  for (let i=1;i<requests.length;i++) assert.ok(requests[i]-requests[i-1]>=30001);
  assert.ok(requests[25]-requests[24]>=90000);
}));

const fairPolicy = { maxWaitingRooms: 120, demandTtlMs: 20_000_000, claimWindowMs: 5_000 };
const denied = (reason, until) => e => e instanceof BullProviderRateLimited && e.reason === reason && e.retryAtMs === until;

test("100 room demands get FIFO turns under continuous noisy room retries and a reopen", () => fixture(async open => {
  let now = 0, gate = open(fairPolicy).gate;
  const dispatched = [];
  const call = room => bullProviderFetch(gate, () => now, async () => {
    dispatched.push(room); return Response.json({quote:true});
  }, room)(template, post);
  await call("busy");
  for (let i=0;i<99;i++) await assert.rejects(call("room-"+i),denied("cooldown",120001));
  await assert.rejects(call("busy"),denied("cooldown",120001));
  assert.equal(gate.plannerStats(now).waitingRooms,100);
  for(let i=0;i<99;i++){
    now += 120001;
    if(i===40) gate=open().gate;
    await assert.rejects(call("busy"),denied("wait_turn",now+5000));
    await call("room-"+i);
    await assert.rejects(call("room-"+i),e=>e instanceof BullProviderRateLimited);
  }
  now += 120001; await call("busy");
  assert.deepEqual(dispatched,["busy",...Array.from({length:99},(_,i)=>"room-"+i),"busy"]);
}));

test("persisted fair mode cannot be bypassed by unscoped or differently configured connections", () => fixture(async open => {
  const gate=open(fairPolicy).gate;
  assert.throws(()=>open({...fairPolicy,maxWaitingRooms:2}),/policy mismatch/);
  const reopened=open().gate;
  let calls=0;
  const send=async()=>{calls++;return Response.json({quote:true});};
  await assert.rejects(bullProviderFetch(reopened,()=>0,send)(template,post),/canonical room/);
  await bullProviderFetch(reopened,()=>0,send,"project:room")(template,post);
  await bullProviderFetch(gate,()=>0,send)(agreement+"/7?chain=base");
  assert.equal(calls,2);
}));

test("unresponsive head expires only its turn, late Retry-After resets the opportunity window", () => fixture(async open => {
  let now=0, gate=open(fairPolicy).gate, calls=0;
  const call=room=>bullProviderFetch(gate,()=>now,async()=>{calls++;return Response.json({});},room)(template,post);
  await call("first");
  await assert.rejects(call("absent"),denied("cooldown",120001));
  await assert.rejects(call("next"),denied("cooldown",120001));
  now=120001; await assert.rejects(call("next"),denied("wait_turn",125001));
  assert.throws(()=>gate.throttle("planner",now+1,"60"),e=>e.retryAtMs===180002);
  now=125001; gate=open().gate;
  await assert.rejects(call("next"),denied("cooldown",180002));
  now=180002; await assert.rejects(call("next"),denied("wait_turn",185002));
  now=185001; await assert.rejects(call("next"),denied("wait_turn",185002));
  now=185002; await call("next");
  assert.equal(calls,2);
}));

test("bounded waiting rooms and expired demand are explicit; same-room duplicates do not grow demand", () => fixture(async open => {
  let now=0, gate=open({maxWaitingRooms:2,demandTtlMs:300000,claimWindowMs:5000}).gate;
  const call=room=>bullProviderFetch(gate,()=>now,async()=>Response.json({}),room)(template,post);
  await call("first");
  for(let i=0;i<10;i++) await assert.rejects(call("a"),denied("cooldown",120001));
  await assert.rejects(call("b"),denied("cooldown",120001));
  await assert.rejects(call("c"),denied("queue_full",120001));
  assert.equal(gate.plannerStats(now).waitingRooms,2);
  now=300000;
  assert.equal(gate.plannerStats(now).waitingRooms,0);
  gate=open().gate;
  await call("c");
  assert.equal(gate.plannerStats(now).waitingRooms,0);
}));

test("a room denied for rate retains demand even though transport reply is an error", () => fixture(async open => {
  let now=0, gate=open(fairPolicy).gate;
  const send=async()=>{throw Error("lost reply");};
  const call=room=>bullProviderFetch(gate,()=>now,send,room)(template,post);
  await assert.rejects(call("a"),/lost reply/);
  await assert.rejects(call("b"),denied("cooldown",120001));
  gate=open().gate;
  now=120001;
  await assert.rejects(call("a"),denied("wait_turn",125001));
  await assert.rejects(call("b"),/lost reply/);
  assert.equal(gate.plannerStats(now).waitingRooms,1);
}));


test("RFC 850 uses the full 50-year timestamp boundary across centuries", () => {
  const date850 = timestamp => {
    const date = new Date(timestamp);
    const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const imf = date.toUTCString();
    return `${weekdays[date.getUTCDay()]}, ${imf.slice(5, 7)}-${imf.slice(8, 11)}-${imf.slice(14, 16)} ${imf.slice(17)}`;
  };
  const now = Date.parse("2026-01-01T12:00:00Z");
  const atBoundary = Date.parse("2076-01-01T12:00:00Z");
  assert.equal(bullRetryAt(date850(atBoundary), now), atBoundary);
  // One second beyond that boundary means the most recent matching past
  // year, so use its weekday too; a year-only pivot misses this case.
  assert.equal(bullRetryAt(date850(Date.parse("1976-01-01T12:00:01Z")), now), now);
  const nextCentury = Date.parse("2110-02-01T12:00:00Z");
  assert.equal(bullRetryAt(date850(nextCentury), Date.parse("2090-01-01T12:00:00Z")), nextCentury);
  assert.equal(bullRetryAt("Fri, 04-Dec-26 10:05:00 GMT", now), now + 3600000);
});
