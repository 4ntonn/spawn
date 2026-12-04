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
  function open() {
    const db = new DatabaseSync(join(dir, "gate.db"));
    connections.push(db);
    const sql = { exec: (q, ...p) => db.prepare(q).all(...p) };
    const tx = fn => {
      db.exec("BEGIN IMMEDIATE");
      try { const result = fn(); db.exec("COMMIT"); return result; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    };
    return { gate: new BullProviderRateGate(sql, tx), queue: new BullObservationQueue(sql, tx, { spacingMs: 30_001, leaseMs: 1000, retryMs: 1000, maxPending: 300, maxPendingPerRoom: 100 }) };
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
  assert.equal(bullRetryAt("Fri, 04 Dec 2026 09:00:00 GMT", now), now);
  assert.equal(bullRetryAt(null, now), now + 3600000);
  assert.equal(bullRetryAt("-1", now), now + 3600000);
  assert.equal(bullRetryAt("9".repeat(400), now), Number.MAX_SAFE_INTEGER);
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
