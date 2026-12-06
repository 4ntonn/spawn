import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, renameSync, copyFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash, endpointKey, conversationPacket } from '../src/core/offline-conversation.mjs';

import { A, B, C, openFixtureWorkbench } from '../../workbench/fixture-host.mjs';
import { OfflineWorker } from '../src/core/offline-workbench.mjs';
import { spawn, spawnSync } from 'node:child_process';
function fixture(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-'));
  const host=openFixtureWorkbench(dir,options);t.after(()=>{host.close();rmSync(dir,{recursive:true,force:true});});return host;
}
function send(f,source,target,key,thread,reply_to,text){const r=f.msg(source,target,key,thread,reply_to,text);return {request:r,receipt:f.ws(source).conversation.enqueue(r,f.who(source).user)};}
const count=(w,table)=>w.store.db.prepare('SELECT count(*) n FROM '+table).get().n;

test('ordinary conversation exchanges actual text and exact replies across independent owner files',t=>{
  const f=fixture(t),{request,receipt}=send(f,A,B,'hello','chat',null,'What is the next task?');
  assert.deepEqual(f.ws(A).conversation.enqueue(request,f.who(A).user),receipt);
  assert.throws(()=>f.ws(A).conversation.enqueue({...request,text:'changed'},f.who(A).user),/OFFLINE_ORIGINAL_CONFLICT/);
  assert.throws(()=>f.ws(A).conversation.enqueue(request,f.who(C).user),/OFFLINE_NOT_AUTHORIZED/);
  f.worker.tick();const inbox=f.ws(B).conversation.read(receipt.original_id,f.who(B).user);assert.equal(inbox.text,'What is the next task?');
  assert.throws(()=>f.ws(B).conversation.read(receipt.original_id,f.who(C).user),/OFFLINE_NOT_AUTHORIZED/);
  const reply=send(f,B,A,'reply','chat',receipt.original_id,'Review the selected evidence.');f.worker.tick();
  assert.equal(f.ws(A).conversation.read(reply.receipt.original_id,f.who(A).user).reply_to,receipt.original_id);
  assert.equal(f.ws(A).conversation.status(receipt.original_id,f.who(A).user).state,'applied');assert.equal(f.worker.snapshot().unresolved,0);
  assert.equal(count(f.ws(A),'offline_conversation_outbox_v1'),1);assert.equal(count(f.ws(B),'offline_conversation_inbox_v1'),1);
  f.revoked.add(endpointKey(A));assert.throws(()=>f.ws(B).conversation.read(receipt.original_id,f.who(B).user),/OFFLINE_NOT_AUTHORIZED/);
});
test('lost response and restart recover one exact original even after source revocation',t=>{
  const f=fixture(t),{request,receipt}=send(f,A,B,'lost');const l=f.ws(A).conversation.claim(f.who(A).service);f.ws(A).conversation.assertLease(l,f.who(A).service);
  const result=f.ws(B).conversation.receive(l.packet,f.who(A).service);assert.equal(result.status,'APPLIED'); // deliberately drop source receipt
  f.reopen();f.revoked.add(endpointKey(A));assert.deepEqual(f.ws(A).conversation.enqueue(request,f.who(A).user),receipt);
  const found=f.worker.reconcileConversation(A,receipt.original_id,f.who(A).user);assert.deepEqual(found,result);assert.deepEqual(f.worker.reconcileConversation(A,receipt.original_id,f.who(A).user),result);
  assert.equal(count(f.ws(A),'offline_conversation_outbox_v1'),1);assert.equal(count(f.ws(B),'offline_conversation_inbox_v1'),1);assert.equal(f.worker.snapshot().unresolved,0);
});
test('cancel before issue is local no-effect; attempted cancel stays charged until authorized recipient seal',t=>{
  const f=fixture(t,{capacity:1});const a=send(f,A,B,'local');const j=f.ws(A).conversation;assert.equal(j.cancel(a.receipt.original_id,f.who(A).user).status,'ORIGINAL_NO_EFFECT');assert.equal(j.counts().unresolved,0);
  const b=send(f,A,B,'issued');const l=j.claim(f.who(A).service);assert.equal(j.cancel(b.receipt.original_id,f.who(A).user).status,'UNKNOWN');assert.throws(()=>j.assertLease(l,f.who(A).service),/OFFLINE_LEASE_STALE/);
  assert.equal(f.worker.reconcileConversation(A,b.receipt.original_id,f.who(A).user).status,'UNKNOWN');assert.equal(j.counts().unresolved,1);
  assert.throws(()=>send(f,A,B,'blocked'),/OFFLINE_CAPACITY/);
  assert.equal(f.worker.reconcileConversation(A,b.receipt.original_id,f.who(A).user,'seal_if_uncommitted',f.who(C).seal).status,'INACCESSIBLE');assert.equal(j.counts().unresolved,1);
  const sealed=f.worker.reconcileConversation(A,b.receipt.original_id,f.who(A).user,'seal_if_uncommitted',f.who(B).seal);assert.equal(sealed.status,'ORIGINAL_NO_EFFECT');assert.equal(j.counts().unresolved,0);
  assert.deepEqual(f.ws(B).conversation.receive(l.packet,f.who(A).service),sealed);assert.throws(()=>f.ws(B).conversation.read(b.receipt.original_id,f.who(B).user),/OFFLINE_NOT_AUTHORIZED/);
  assert.equal(send(f,A,B,'allowed').receipt.original_id.startsWith('sha256:'),true);
});
test('expired lease and retry exhaustion retain an uncertain slot across restart and drain',t=>{
  const f=fixture(t,{capacity:1});const {receipt}=send(f,A,B,'unknown');let j=f.ws(A).conversation;const first=j.claim(f.who(A).service);f.advance(101);const second=j.claim(f.who(A).service);assert.equal(second.attempt,2);assert.throws(()=>j.assertLease(first,f.who(A).service),/OFFLINE_LEASE_STALE/);f.advance(101);assert.equal(j.claim(f.who(A).service),null);assert.equal(j.status(receipt.original_id,f.who(A).user).state,'unknown');assert.equal(j.status(receipt.original_id,f.who(A).user).cancelled,false);assert.throws(()=>f.worker.reconcileConversation(A,receipt.original_id,f.who(A).user,'seal_if_uncommitted',f.who(B).seal),/OFFLINE_CANCEL_REQUIRED/);
  f.advance(100000);f.reopen();const report=f.worker.drain();assert.equal(report.drained,false);assert.equal(report.unresolved,1);assert.equal(report.draining,true);assert.throws(()=>send(f,B,A,'drain-intake'),/OFFLINE_INTAKE_CLOSED/);f.reopen();assert.equal(f.worker.snapshot().draining,true);f.worker.resume();assert.throws(()=>send(f,A,B,'still-full','chat',null,'x'),/OFFLINE_INTAKE_CLOSED|OFFLINE_CAPACITY/);assert.equal(f.worker.snapshot().unresolved,1);
});
test('drain reconciles an already retained delivery but does not lease queued work',t=>{
  const f=fixture(t);const lost=send(f,A,B,'lost','a'),queued=send(f,A,B,'queued','b');const lease=f.ws(A).conversation.claim(f.who(A).service);assert.equal(lease.packet.reference.original_id,lost.receipt.original_id);f.ws(B).conversation.receive(lease.packet,f.who(A).service);
  const report=f.worker.drain();assert.equal(report.drained,false);assert.equal(report.unresolved,1);assert.equal(f.ws(A).conversation.status(queued.receipt.original_id,f.who(A).user).attempts,0);f.worker.resume();assert.equal(f.worker.tick().drained,true);
});
test('bounded round-robin visits different threads and endpoints, including after restart',t=>{
  const f=fixture(t);for(let i=0;i<4;i++)send(f,A,B,'a'+i,'a');const b=send(f,A,B,'b','b'),other=send(f,C,B,'other','other');
  assert.throws(()=>f.worker.tick(25),/OFFLINE_WORKER_LIMIT/);const first=f.worker.tick(1);assert.equal(first.visits,1);assert.equal(f.ws(A).conversation.counts().unresolved,4);f.reopen();f.worker.tick(12);assert.equal(f.ws(A).conversation.status(b.receipt.original_id,f.who(A).user).state,'applied');assert.equal(f.ws(C).conversation.status(other.receipt.original_id,f.who(C).user).state,'applied');assert.ok(f.ws(A).conversation.counts().unresolved>0);
});
test('published research transport participates in worker fairness and reconciles lost ACK across independent stores',t=>{
  const f=fixture(t),a=f.ws(A),b=f.ws(B),e=f.research(A,B,'research-root'),r=a.research.transport.append(e,f.who(A).user);const lease=a.research.claim(f.who(A).service);a.research.assertLease(lease,f.who(A).service);const ack=b.research.transport.receive(lease.packet,f.who(A).service);assert.deepEqual(ack,r);
  f.reopen();f.revoked.add(endpointKey(A));f.worker.tick();assert.equal(f.ws(A).research.transport.status(r.delivery_id,f.who(A).user).state,'delivered');assert.equal(count(f.ws(A),'research_outbox_v1'),1);assert.equal(count(f.ws(B),'research_inbox_v1'),1);assert.equal(f.worker.snapshot().unresolved,0);
});
test('research absence remains UNKNOWN, keeps the published original charged, and does not mint a negative fence',t=>{
  const f=fixture(t),a=f.ws(A),e=f.research(A,B,'unknown-research'),r=a.research.transport.append(e,f.who(A).user);a.research.claim(f.who(A).service);f.reopen();f.revoked.add(endpointKey(A));const report=f.worker.drain();assert.equal(report.unresolved,1);assert.equal(f.ws(A).research.observation(r.delivery_id,f.who(A).user).status,'UNKNOWN');assert.equal(f.ws(A).research.counts().retained,1);assert.equal(count(f.ws(B),'research_inbox_v1'),0);
});
test('original receipt, negative fence, and current authority are independently checked',t=>{
  const f=fixture(t),{receipt}=send(f,A,B,'guard');const j=f.ws(A).conversation,l=j.claim(f.who(A).service),o=f.ws(B).conversation.receive(l.packet,f.who(A).service);
  assert.throws(()=>j.settle(receipt.original_id,o,f.who(C).service),/OFFLINE_NOT_AUTHORIZED/);assert.throws(()=>j.settle(receipt.original_id,{...o,receipt_sha256:hash('forged')},f.who(B).service),/OFFLINE_OBSERVATION_CHANGED/);
  f.unavailable.add(f.who(B).owner);assert.equal(f.worker.reconcileConversation(A,receipt.original_id,f.who(A).user).reason,'NATIVE_JOURNAL_UNAVAILABLE');assert.equal(j.counts().unresolved,1);
  f.unavailable.clear();assert.deepEqual(f.worker.reconcileConversation(A,receipt.original_id,f.who(A).user),o);
});
test('store identity and limit policy are pinned; asynchronous transactions roll back',t=>{
  const f=fixture(t),a=f.ws(A);assert.throws(()=>a.store.atomic(()=>{a.store.setMeta('transient','yes');return Promise.resolve('bad');}),/OFFLINE_ASYNC_TRANSACTION/);assert.equal(a.store.getMeta('transient'),null);assert.throws(()=>a.store.pinPolicy('endpoint',B),/OFFLINE_POLICY_CHANGED/);assert.throws(()=>a.store.pinPolicy('conversation',{capacity:999}),/OFFLINE_POLICY_CHANGED/);
});

const hostUrl=new URL('../../workbench/fixture-host.mjs',import.meta.url).href;
function childCode(body){return `import { A,B,openFixtureWorkbench } from ${JSON.stringify(hostUrl)};const f=openFixtureWorkbench(process.argv[1]);${body}`;}
function childArgs(dir,body){return ['--experimental-sqlite','--input-type=module','-e',childCode(body),dir];}
test('actual process termination after recipient commit recovers original on fresh process identity handles',t=>{
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-crash-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const crashed=spawnSync(process.execPath,childArgs(dir,`const r=f.msg(A,B,'crash');const original=f.ws(A).conversation.enqueue(r,f.who(A).user);const lease=f.ws(A).conversation.claim(f.who(A).service);f.ws(A).conversation.assertLease(lease,f.who(A).service);f.ws(B).conversation.receive(lease.packet,f.who(A).service);process.stderr.write('AFTER_DURABLE_RECEIPT\\n',()=>process.kill(process.pid,'SIGKILL'));`),{encoding:'utf8',timeout:10000});
  assert.equal(crashed.signal,'SIGKILL',crashed.stderr);assert.match(crashed.stderr,/AFTER_DURABLE_RECEIPT/);
  const f=openFixtureWorkbench(dir);try{const original=f.ws(A).conversation.enqueue(f.msg(A,B,'crash'),f.who(A).user);assert.equal(f.worker.snapshot().unresolved,1);assert.equal(f.worker.reconcileConversation(A,original.original_id,f.who(A).user).status,'APPLIED');assert.equal(f.worker.reconcileConversation(A,original.original_id,f.who(A).user).status,'APPLIED');assert.equal(count(f.ws(A),'offline_conversation_outbox_v1'),1);assert.equal(count(f.ws(B),'offline_conversation_inbox_v1'),1);}finally{f.close();}
});
function launch(dir,body){return new Promise((resolve,reject)=>{const child=spawn(process.execPath,childArgs(dir,body),{stdio:['ignore','pipe','pipe']});let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);const timer=setTimeout(()=>child.kill('SIGKILL'),10000);child.on('error',e=>{clearTimeout(timer);reject(e);});child.on('close',(code,signal)=>{clearTimeout(timer);resolve({code,signal,out,err});});});}
test('competing independent processes lease one original only once at the same clock instant',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-lease-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=openFixtureWorkbench(dir);const receipt=send(f,A,B,'race').receipt;f.close();
  const body=`const l=f.ws(A).conversation.claim(f.who(A).service);console.log(JSON.stringify(l?{id:l.packet.reference.original_id,attempt:l.attempt}:null));f.close();`;
  const results=await Promise.all([launch(dir,body),launch(dir,body)]);for(const r of results)assert.equal(r.code,0,r.err);assert.deepEqual(results.map(r=>JSON.parse(r.out)).filter(Boolean),[{id:receipt.original_id,attempt:1}]);
  const g=openFixtureWorkbench(dir);try{assert.equal(g.worker.snapshot().unresolved,1);assert.equal(g.ws(A).conversation.status(receipt.original_id,g.who(A).user).attempts,1);}finally{g.close();}
});
test('research scheduler advances past denied or pending threads and accepts only bound observations',t=>{
  const f=fixture(t),a=f.ws(A);const first=a.research.transport.append(f.research(A,B,'a'),f.who(A).user),second=a.research.transport.append(f.research(A,C,'b'),f.who(A).user);
  const x=a.research.claim(f.who(A).service);assert.equal(x.packet.delivery_id,first.delivery_id);const y=a.research.claim(f.who(A).service);assert.equal(y.packet.delivery_id,second.delivery_id);
  const ref={delivery_id:y.packet.delivery_id,envelope_sha256:y.packet.envelope_sha256,coordinator:y.packet.coordinator,target:y.packet.envelope.target};const o=f.ws(C).research.observe(ref,f.who(A).service);assert.equal(o.status,'UNKNOWN');assert.throws(()=>a.research.settle(ref,{...o,envelope_sha256:hash('changed')},f.who(C).service),/OFFLINE_OBSERVATION_CHANGED/);assert.equal(a.research.counts().charged,2);
});
test('independent recipient consent can deny fresh delivery while original remains charged',t=>{
  const f=fixture(t,{capacity:1}),{receipt}=send(f,A,B,'recipient-withdrawn');
  f.withdrawn.add(endpointKey(B));f.worker.tick();
  const j=f.ws(A).conversation;assert.equal(j.status(receipt.original_id,f.who(A).user).state,'unknown');
  assert.equal(j.counts().charged,1);assert.equal(count(f.ws(B),'offline_conversation_inbox_v1'),0);
  assert.throws(()=>send(f,A,C,'not-free'),/OFFLINE_CAPACITY/);
  f.reopen();assert.equal(f.worker.snapshot().unresolved,1);f.withdrawn.clear();f.advance(101);f.worker.tick();
  assert.equal(j===f.ws(A).conversation,false);assert.equal(f.ws(A).conversation.status(receipt.original_id,f.who(A).user).state,'applied');
});
test('an actual receipt and a recipient-side negative seal race to exactly one disposition',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-seal-race-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=openFixtureWorkbench(dir),{receipt}=send(f,A,B,'seal-race');const lease=f.ws(A).conversation.claim(f.who(A).service);f.ws(A).conversation.cancel(receipt.original_id,f.who(A).user);f.ws(A).conversation.prepareRecovery(receipt.original_id,f.who(A).user,'seal_if_uncommitted');f.close();
  const packet=JSON.stringify(lease.packet),ref=JSON.stringify(lease.packet.reference);
  const a=launch(dir,`const o=f.ws(B).conversation.receive(${packet},f.who(A).service);console.log(JSON.stringify(o));f.close();`);
  const b=launch(dir,`const o=f.ws(B).conversation.observe(${ref},f.who(B).seal,'seal_if_uncommitted');console.log(JSON.stringify(o));f.close();`);
  const results=await Promise.all([a,b]);for(const r of results)assert.equal(r.code,0,r.err);const [left,right]=results.map(r=>JSON.parse(r.out));assert.deepEqual(left,right);assert.ok(['APPLIED','ORIGINAL_NO_EFFECT'].includes(left.status));
  const g=openFixtureWorkbench(dir);try{assert.equal(count(g.ws(B),'offline_conversation_inbox_v1'),1);assert.deepEqual(g.worker.reconcileConversation(A,receipt.original_id,g.who(A).user),left);assert.equal(g.worker.snapshot().unresolved,0);}finally{g.close();}
});

test('a retained negative fence cannot serve as an ordinary reply parent',t=>{
  const f=fixture(t),{receipt}=send(f,A,B,'sealed-parent');const a=f.ws(A).conversation;
  const lease=a.claim(f.who(A).service);assert.ok(lease);a.cancel(receipt.original_id,f.who(A).user);
  const sealed=f.worker.reconcileConversation(A,receipt.original_id,f.who(A).user,'seal_if_uncommitted',f.who(B).seal);
  assert.equal(sealed.status,'ORIGINAL_NO_EFFECT');
  const reply=conversationPacket(f.msg(B,A,'contradictory-reply','chat',receipt.original_id,'Cannot follow a negative fence.'));
  assert.throws(()=>a.receive(reply,f.who(B).service),/OFFLINE_REPLY_PARENT/);
  assert.equal(count(f.ws(A),'offline_conversation_inbox_v1'),0);
  assert.deepEqual(a.status(receipt.original_id,f.who(A).user).result,sealed);
});
test('reply admission verifies the actual retained parent receipt, not only its packet',t=>{
  const f=fixture(t),{receipt}=send(f,A,B,'parent-corrupt');f.worker.tick();
  const b=f.ws(B);const row=b.store.db.prepare('SELECT result FROM offline_conversation_inbox_v1 WHERE id=?').get(receipt.original_id);
  const corrupt={...JSON.parse(row.result),receipt_sha256:hash('substitution')};
  b.store.db.prepare('UPDATE offline_conversation_inbox_v1 SET result=? WHERE id=?').run(JSON.stringify(corrupt),receipt.original_id);
  assert.throws(()=>send(f,B,A,'corrupt-reply','chat',receipt.original_id),/OFFLINE_OBSERVATION_CHANGED/);
  assert.equal(b.conversation.counts().retained,0);
});
test('a genuine recipient reply may arrive before the parent acknowledgement without settling it',t=>{
  const f=fixture(t),{receipt}=send(f,A,B,'parent-ack-lost');const a=f.ws(A).conversation,b=f.ws(B).conversation;
  const l=a.claim(f.who(A).service);const parent=b.receive(l.packet,f.who(A).service);
  const response=send(f,B,A,'valid-reply','chat',receipt.original_id);const reply=b.claim(f.who(B).service);
  assert.equal(a.receive(reply.packet,f.who(B).service).status,'APPLIED');
  assert.equal(a.status(receipt.original_id,f.who(A).user).state,'leased');
  assert.equal(a.counts().charged,1);assert.equal(a.read(response.receipt.original_id,f.who(A).user).reply_to,receipt.original_id);
  assert.deepEqual(f.worker.reconcileConversation(A,receipt.original_id,f.who(A).user),parent);
});
test('a new process preserves the fixture clock, bilateral revocation and unresolved original',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-authority-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=openFixtureWorkbench(dir),{receipt}=send(f,A,B,'revoked-restart');const l=f.ws(A).conversation.claim(f.who(A).service);
  f.advance(101);f.revoked.add(endpointKey(A));f.withdrawn.add(endpointKey(B));f.close();
  const child=await launch(dir,`const {endpointKey}=await import(${JSON.stringify(new URL('../src/core/offline-conversation.mjs',import.meta.url).href)});const prior=f.ws(A).conversation.status(${JSON.stringify(receipt.original_id)},f.who(A).user);const lease=f.ws(A).conversation.claim(f.who(A).service);let stale=false;try{f.ws(A).conversation.assertLease(${JSON.stringify(l)},f.who(A).service);}catch{stale=true;}console.log(JSON.stringify({now:f.now(),revoked:f.revoked.has(endpointKey(A)),withdrawn:f.withdrawn.has(endpointKey(B)),attempts:prior.attempts,lease,stale,charged:f.ws(A).conversation.counts().charged}));f.close();`);
  assert.equal(child.code,0,child.err);assert.deepEqual(JSON.parse(child.out),{now:1101,revoked:true,withdrawn:true,attempts:1,lease:null,stale:true,charged:1});
});

test('missing retained fixture authority or clock never resets a prior workspace to fresh authority',t=>{
  const f=fixture(t);send(f,A,B,'legacy-authority');
  f.ws(A).store.db.prepare('DELETE FROM offline_workbench_meta_v1 WHERE key=?').run('pin:fixture-authority');
  assert.throws(()=>f.reopen(),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);
  // Failure closes local connections but never erases the retained original.
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-missing-clock-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const g=openFixtureWorkbench(dir);send(g,A,B,'missing-clock');g.worker.control.db.prepare('DELETE FROM offline_workbench_meta_v1 WHERE key=?').run('fixture-time');g.close();
  assert.throws(()=>openFixtureWorkbench(dir),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);
  assert.throws(()=>openFixtureWorkbench(dir),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);
});

test('missing durable consent flag is not treated as an authorized fresh grant',t=>{
  const f=fixture(t);send(f,A,B,'missing-revocation');f.revoked.add(endpointKey(A));
  f.ws(A).store.db.prepare('DELETE FROM offline_workbench_meta_v1 WHERE key=?').run('fixture-flag:revoked');
  assert.throws(()=>f.reopen(),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);
});


test('missing whole workspace never recreates an empty queue or releases its charged original',t=>{
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-lost-store-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=openFixtureWorkbench(dir),{receipt}=send(f,A,B,'retained-before-loss');f.ws(A).conversation.claim(f.who(A).service);f.close();
  const path=join(dir,'workspace-0.sqlite'),saved=join(dir,'original.sqlite');renameSync(path,saved);
  assert.throws(()=>f.reopen(),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);assert.equal(existsSync(path),false);
  const db=new DatabaseSync(saved,{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) n FROM offline_conversation_outbox_v1').get().n,1);}finally{db.close();}
  renameSync(saved,path);f.reopen();try{assert.equal(f.ws(A).conversation.status(receipt.original_id,f.who(A).user).attempts,1);assert.equal(f.worker.snapshot().unresolved,1);}finally{f.close();}
});
test('an independently initialized database with the same room alias cannot substitute for an original store generation',t=>{
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-generation-')),other=mkdtempSync(join(tmpdir(),'spawn-workbench-substitute-'));t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(other,{recursive:true,force:true});});
  const f=openFixtureWorkbench(dir),{receipt}=send(f,A,B,'original-generation');f.close();const g=openFixtureWorkbench(other);g.close();
  const path=join(dir,'workspace-0.sqlite'),saved=join(dir,'original.sqlite');renameSync(path,saved);copyFileSync(join(other,'workspace-0.sqlite'),path);
  assert.throws(()=>openFixtureWorkbench(dir),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);rmSync(path);renameSync(saved,path);
  f.reopen();try{assert.equal(f.ws(A).conversation.status(receipt.original_id,f.who(A).user).state,'queued');assert.equal(f.worker.snapshot().unresolved,1);}finally{f.close();}
});
test('incomplete topology bootstrap and missing durable drain state fail closed',t=>{
  const f=fixture(t);send(f,A,B,'drain-marker');f.worker.drain();f.ws(B).store.db.prepare('DELETE FROM offline_workbench_meta_v1 WHERE key=?').run('draining');
  assert.throws(()=>f.reopen(),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-bootstrap-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const g=openFixtureWorkbench(dir),control=g.worker.control;const topology=JSON.parse(control.getMeta('fixture-topology'));control.atomic(()=>control.setMeta('fixture-topology',JSON.stringify({...topology,state:'preparing'})));g.close();
  assert.throws(()=>openFixtureWorkbench(dir),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);assert.throws(()=>openFixtureWorkbench(dir),/FIXTURE_AUTHORITY_STATE_UNAVAILABLE/);
});
test('recipient negative fence needs a separate durable exact source request, not cancellation alone',t=>{
  const f=fixture(t,{capacity:1}),{receipt}=send(f,A,B,'explicit-seal');const a=f.ws(A).conversation,b=f.ws(B).conversation,l=a.claim(f.who(A).service),ref=l.packet.reference;
  const denied=()=>b.observe(ref,f.who(B).seal,'seal_if_uncommitted');assert.equal(denied().status,'INACCESSIBLE');a.cancel(receipt.original_id,f.who(A).user);assert.equal(denied().status,'INACCESSIBLE');
  const forged={...receipt,status:'ORIGINAL_NO_EFFECT',fence:{kind:'durable_terminal_fence',authority:'recipient',seal_id:hash(['conversation-fence','recipient',ref])}};
  assert.throws(()=>a.settle(receipt.original_id,forged,f.who(B).service),/OFFLINE_SEAL_REQUEST_REQUIRED/);assert.equal(a.counts().charged,1);
  a.prepareRecovery(receipt.original_id,f.who(A).user,'seal_if_uncommitted');f.reopen();
  assert.equal(count(f.ws(A),'offline_conversation_seal_requests_v1'),1);const sealed=f.worker.reconcileConversation(A,receipt.original_id,f.who(A).user,'seal_if_uncommitted',f.who(B).seal);assert.equal(sealed.status,'ORIGINAL_NO_EFFECT');assert.equal(f.ws(A).conversation.counts().charged,0);assert.equal(count(f.ws(A),'offline_conversation_seal_requests_v1'),1);
});
test('explicit research reconciliation recovers exact lost ACK after restart without another attempt',t=>{
  const f=fixture(t),a=f.ws(A),r=a.research.transport.append(f.research(A,B,'explicit-research'),f.who(A).user);
  assert.equal(f.worker.reconcileResearch(A,r.delivery_id,f.who(A).user).status,'UNKNOWN');const lease=a.research.claim(f.who(A).service);f.ws(B).research.transport.receive(lease.packet,f.who(A).service);f.reopen();
  assert.throws(()=>f.worker.reconcileResearch(A,r.delivery_id,f.who(C).user),/RESEARCH_NOT_AUTHORIZED/);
  const observation=f.worker.reconcileResearch(A,r.delivery_id,f.who(A).user);assert.equal(observation.status,'APPLIED');assert.deepEqual(observation.receipt,r);assert.deepEqual(f.worker.reconcileResearch(A,r.delivery_id,f.who(A).user),observation);assert.equal(f.ws(A).research.transport.status(r.delivery_id,f.who(A).user).attempts,1);assert.equal(f.ws(A).research.counts().unresolved,0);assert.equal(f.ws(A).research.counts().charged,1);assert.equal(count(f.ws(B),'research_inbox_v1'),1);
});
test('explicit absent research result remains unknown and direct retained acknowledgement has useful observation',t=>{
  const f=fixture(t),a=f.ws(A),r=a.research.transport.append(f.research(A,B,'absent-research'),f.who(A).user),lease=a.research.claim(f.who(A).service);
  assert.equal(f.worker.reconcileResearch(A,r.delivery_id,f.who(A).user).status,'UNKNOWN');f.revoked.add(endpointKey(A));f.worker.drain();assert.equal(a.research.counts().unresolved,1);assert.equal(a.research.counts().charged,1);
  f.revoked.clear();const ack=f.ws(B).research.transport.receive(lease.packet,f.who(A).service);a.research.transport.acknowledge(ack,f.who(B).service);assert.equal(a.research.observation(r.delivery_id,f.who(A).user).status,'APPLIED');assert.equal(a.research.counts().unresolved,0);assert.equal(a.research.counts().charged,1);
});

// Two handles on the same files, as two worker processes. The operator's resume()
// runs on one handle exactly when the other has read the control flag but has not
// yet copied it to the endpoints. It must either win (intake reopens) or be refused
// (control stays draining); it must never leave control resumed and endpoints closed.
function racingResume(t,race){
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-'));
  const operator=openFixtureWorkbench(dir),other=openFixtureWorkbench(dir);
  t.after(()=>{operator.close();other.close();rmSync(dir,{recursive:true,force:true});});
  operator.worker.control.db.exec('PRAGMA busy_timeout=0');
  const refused=[];
  const store=other.ws(A).store,write=store.setDraining.bind(store);let armed=false,fired=false;
  store.setDraining=value=>{if(armed&&value){armed=false;fired=true;try{operator.worker.resume();}catch(error){refused.push(error.message);}}return write(value);};
  race(other,()=>{armed=true;});
  assert.ok(fired,'resume ran inside the race window');
  const flags=[A,B,C].map(s=>operator.ws(s).store.draining());
  assert.ok(flags.every(flag=>flag===operator.worker.snapshot().draining),'control '+operator.worker.snapshot().draining+', endpoints '+flags);
  operator.worker.resume();
  assert.equal(operator.worker.snapshot().draining,false);
  send(operator,A,B,'after-resume');
  return refused;
}
test('a restart that races resume() cannot leave endpoints draining under a resumed control',t=>{
  racingResume(t,(other,arm)=>{
    other.worker.drain();arm();
    new OfflineWorker(other.worker.control,[A,B,C].map(s=>({workspace:other.ws(s),serviceSubject:other.who(s).service})));
  });
});
test('a drain that races resume() cannot leave endpoints draining under a resumed control',t=>{
  racingResume(t,(other,arm)=>{arm();other.worker.drain();});
});
test('a restart inside resume() cannot reapply drain after the endpoints were reopened',t=>{
  const dir=mkdtempSync(join(tmpdir(),'spawn-workbench-'));
  const operator=openFixtureWorkbench(dir),other=openFixtureWorkbench(dir);
  t.after(()=>{operator.close();other.close();rmSync(dir,{recursive:true,force:true});});
  other.worker.control.db.exec('PRAGMA busy_timeout=0');
  const restart=()=>new OfflineWorker(other.worker.control,[A,B,C].map(s=>({workspace:other.ws(s),serviceSubject:other.who(s).service})));
  operator.worker.drain();
  const store=operator.ws(C).store,write=store.setDraining.bind(store);let fired=false;
  store.setDraining=value=>{const result=write(value);if(!value&&!fired){fired=true;try{restart();}catch{}}return result;};
  operator.worker.resume();
  assert.ok(fired,'the restart ran inside resume()');
  restart();
  assert.equal(operator.worker.snapshot().draining,false);
  assert.deepEqual([A,B,C].map(s=>operator.ws(s).store.draining()),[false,false,false]);
  send(operator,A,B,'after-resume');
});
