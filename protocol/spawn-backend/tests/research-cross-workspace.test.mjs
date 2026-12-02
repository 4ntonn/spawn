import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { crossWorkspaceResearchExchange } from '../src/core/research-cross-workspace.mjs';

const H=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
const P=(owner_id,project_id)=>({owner_id,project_id,wallet_public_key:'fixture-'+owner_id});
const A=P('owner-a','project-a'),B=P('owner-b','project-b'),C=P('owner-c','project-c');
const room=(p,room_id,revision=1)=>({owner_id:p.owner_id,project_id:p.project_id,room_id,revision});
const a=room(A,'main'),b=room(B,'contributor'),c=room(C,'outside');
const spec={version:'spawn.research.cross-workspace.v1',assignment:{agenda_id:'agenda',question_id:'question',assignment_id:'assignment'},coordinator:a,participant:b,thread_ref:'thread',expires_at_ms:90000};
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'research-cross-'));let db,sql,clock=1000,failCommit=false,hook=null;
  let sa,sb,sc;const observed=[];const workspaceRooms=new Map();
  const makeBinding=(p,n)=>({session_ref:'session-'+p.owner_id+'-'+n,session_epoch:1,scope:{owner_id:p.owner_id,project_id:p.project_id},expires_at_ms:100000});
  function open(){db=new DatabaseSync(join(dir,'auth.sqlite'));sql={exec:(q,...p)=>db.prepare(q).all(...p)};db.exec('CREATE TABLE IF NOT EXISTS fixture_sessions(ref TEXT PRIMARY KEY,body TEXT NOT NULL)');}
  function install(p,n){const binding=makeBinding(p,n);db.prepare('INSERT INTO fixture_sessions VALUES(?,?)').run(binding.session_ref,JSON.stringify({principal:p,binding,active:true}));return binding;}
  function resolve(s){const row=db.prepare('SELECT body FROM fixture_sessions WHERE ref=?').get(s.session_ref);const record=row&&JSON.parse(row.body);assert.ok(record?.active&&record.binding.expires_at_ms>clock,'UNAUTHENTICATED');assert.deepEqual(record.binding,s);return {principal:record.principal,binding:record.binding};}
  // Synthetic managed-session and workspace observation adapters. The real
  // central transport/participation code, exact wire parser and SQLite run here.
  function transaction(bindings,fn){db.exec('BEGIN IMMEDIATE');try{const current=bindings.map(resolve),v=fn(current);if(failCommit)throw Error('AUTH_COMMIT_REVOKED');assert.deepEqual(bindings.map(resolve),current);db.exec('COMMIT');return v;}catch(e){db.exec('ROLLBACK');throw e;}}
  const auth={withCurrentManagedSession(s,b,fn){assert.equal(s,sql);return transaction([b],xs=>fn(xs[0]));},withCurrentManagedSessions(s,bs,fn){assert.equal(s,sql);return transaction(bs,fn);}};
  function roomKey(x){return [x.owner_id,x.project_id,x.room_id].join('/');}
  function setRoom(x,extra={}){workspaceRooms.set(roomKey(x),{...x,visibility:'public',kind:'research',...extra});}
  async function observeRoom(current,expected){assert.equal(current.principal.owner_id,expected.owner_id);assert.equal(current.principal.project_id,expected.project_id);observed.push(roomKey(expected));const v=workspaceRooms.get(roomKey(expected));if(hook){const f=hook;hook=null;await f();}if(!v)throw Error('ROOM_NOT_FOUND');return structuredClone(v);}
  open();sa=install(A,1);sb=install(B,1);sc=install(C,1);[a,b,c].forEach(x=>setRoom(x));
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const call=(binding,command,connected)=>crossWorkspaceResearchExchange({sql,auth,connected,hash:H,noSecrets:s=>!s.includes('SECRET_SENTINEL'),observeRoom,now:()=>clock},binding,command);
  const joinA=(s=spec)=>call(sa,{operation:'join',spec:s}),joinB=(s=spec)=>call(sb,{operation:'join',spec:s});
  const ready=async()=>{const x=await joinA(),y=await joinB();assert.equal(x.exchange_id,y.exchange_id);return x.exchange_id;};
  const send=(exchange_id,sequence=1,reply_to=null,payload={kind:'request',question_sha256:H('question')},extra={})=>({operation:'send',exchange_id,original_key:'original-'+sequence,message_id:'message-'+sequence,sequence,reply_to,payload,...extra});
  function revokeSession(s){const r=JSON.parse(db.prepare('SELECT body FROM fixture_sessions WHERE ref=?').get(s.session_ref).body);r.active=false;db.prepare('UPDATE fixture_sessions SET body=? WHERE ref=?').run(JSON.stringify(r),s.session_ref);}
  function counts(){return ['research_cross_exchanges_v1','research_cross_messages_v1','research_outbox_v1','research_inbox_v1'].map(table=>{const found=db.prepare('SELECT name FROM sqlite_master WHERE name=?').get(table);return found?db.prepare('SELECT COUNT(*) n FROM '+table).get().n:0;});}
  return {call,joinA,joinB,ready,send,observed,setRoom,counts,get sa(){return sa;},get sb(){return sb;},get sc(){return sc;},advance:n=>clock+=n,afterObservation:f=>hook=f,revokeSession,failCommit:v=>failCommit=v,reconnectA(){sa=install(A,2);},reconnectB(){sb=install(B,2);},reopen(){db.close();open();}};
}
const read=(exchange_id,delivery_id)=>({operation:'read',exchange_id,delivery_id});
const status=(exchange_id,delivery_id)=>({operation:'status',exchange_id,delivery_id});

test('expired exchanges release admission capacity and retain the original delivery receipt', async t => {
  const h = setup(t);
  const id = await h.ready();
  const original = await h.call(h.sa, h.send(id));
  for (let i = 1; i < 64; i++) await h.joinA({...spec, thread_ref:'capacity-' + i});
  const next = {...spec, thread_ref:'next', expires_at_ms:99000};
  await assert.rejects(h.joinA(next), /RESEARCH_CROSS_CAPACITY/);
  assert.equal((await h.joinA()).exchange_id, id);
  h.advance(spec.expires_at_ms - 1000);
  assert.equal((await h.joinA(next)).state, 'pending');
  assert.deepEqual(await h.call(h.sa, status(id, original.delivery_id)),
    {receipt:original, consent_state:'expired'});
});

test('bilateral consent, separate workspace scopes, request/accept/progress/cancel and selected recipient only',async t=>{
  const h=setup(t);const first=await h.joinA();assert.equal(first.state,'pending');assert.deepEqual(h.observed,['owner-a/project-a/main']);
  const id=first.exchange_id;await assert.rejects(h.call(h.sa,h.send(id)),/JOIN_REQUIRED/);assert.equal((await h.joinB()).state,'ready');
  const r=await h.call(h.sa,h.send(id));assert.equal(r.state,'delivered');const message=await h.call(h.sb,read(id,r.delivery_id));assert.equal(message.payload.kind,'request');assert.notEqual(message.source.project_ref,message.target.project_ref);assert.ok(!JSON.stringify(message).includes('owner-a'));assert.ok(!JSON.stringify(message).includes('fixture-owner-a'));
  await assert.rejects(h.call(h.sa,read(id,r.delivery_id)),/DENIED/);await assert.rejects(h.call(h.sc,read(id,r.delivery_id)),/DENIED/);
  const ack=await h.call(h.sb,h.send(id,2,'message-1',{kind:'accept',reason:'Accepted'}));assert.equal((await h.call(h.sa,read(id,ack.delivery_id))).payload.kind,'accept');
  const p=await h.call(h.sb,h.send(id,3,'message-2',{kind:'progress',text:'Selected result'}));assert.equal((await h.call(h.sa,read(id,p.delivery_id))).payload.text,'Selected result');
  const stop=await h.call(h.sa,h.send(id,4,'message-3',{kind:'cancel',reason:'Stop'}));assert.equal((await h.call(h.sb,read(id,stop.delivery_id))).payload.kind,'cancel');
  await assert.rejects(h.call(h.sb,h.send(id,5,'message-4',{kind:'progress',text:'Late'})),/THREAD_CLOSED/);assert.deepEqual(h.counts(),[1,4,4,4]);
});
test('exact replay survives restart and source reconnect; changed original and third-party reads denied',async t=>{
  const h=setup(t),id=await h.ready(),cmd=h.send(id),r=await h.call(h.sa,cmd);h.reopen();h.revokeSession(h.sa);h.reconnectA();
  assert.deepEqual(await h.call(h.sa,cmd),r);await assert.rejects(h.call(h.sa,{...cmd,payload:{kind:'request',question_sha256:H('changed')}}),/ORIGINAL_CONFLICT/);assert.deepEqual(h.counts(),[1,1,1,1]);
  assert.equal((await h.call(h.sb,read(id,r.delivery_id))).payload.kind,'request');await assert.rejects(h.call(h.sc,status(id,r.delivery_id)),/DENIED/);await assert.rejects(h.call(h.sb,status(id,r.delivery_id)),/DENIED/);
  await assert.rejects(h.call(h.sb,h.send(id,2,'message-1',{kind:'accept',reason:'Accept'})),/UNAUTHENTICATED/);
  await h.joinA();assert.equal((await h.call(h.sb,h.send(id,2,'message-1',{kind:'accept',reason:'Accept'}))).state,'delivered');
});
test('exact recipient spec, wrong workspace/revision, private and nonresearch rooms, explicit opt-in only',async t=>{
  const h=setup(t);await assert.rejects(h.call(h.sc,{operation:'join',spec}),/DENIED/);assert.equal(h.observed.length,0);
  await assert.rejects(h.call(h.sa, null), { message: 'RESEARCH_CROSS_COMMAND' });
  const first=await h.joinA();h.setRoom(b,{visibility:'private'});await assert.rejects(h.joinB(),/ROOM_CHANGED/);h.setRoom(b,{kind:'coding'});await assert.rejects(h.joinB(),/ROOM_CHANGED/);h.setRoom(b,{revision:2});await assert.rejects(h.joinB(),/ROOM_CHANGED/);h.setRoom(b);
  const altered={...spec,thread_ref:'other-thread'};const mismatch=await h.joinB(altered);assert.notEqual(first.exchange_id,mismatch.exchange_id);await assert.rejects(h.call(h.sa,h.send(first.exchange_id)),/JOIN_REQUIRED/);
  await h.joinB();await assert.rejects(h.call(h.sa,h.send(first.exchange_id,1,null,{kind:'request',question_sha256:H('q'),input:{kind:'file'}})),/PAYLOAD/);
  await assert.rejects(h.call(h.sa,h.send(first.exchange_id,1,null,{kind:'progress',text:'SECRET_SENTINEL'})),/PAYLOAD/);await assert.rejects(h.call(h.sa,{...h.send(first.exchange_id),actor:{principal_ref:'spoof'}}),/COMMAND/);
  assert.deepEqual(h.counts(),[2,0,0,0]);
});
test('revocation between observation and commit and during read blocks fresh effects; receipt remains',async t=>{
  const h=setup(t),id=await h.ready();h.afterObservation(()=>h.call(h.sb,{operation:'revoke',exchange_id:id}));await assert.rejects(h.call(h.sa,h.send(id)),/CHANGED/);assert.deepEqual(h.counts(),[1,0,0,0]);await assert.rejects(h.joinA(),/DENIED/);
  const s2={...spec,thread_ref:'second'},x=await h.joinA(s2);await h.joinB(s2);const r=await h.call(h.sa,h.send(x.exchange_id));h.afterObservation(()=>h.call(h.sa,{operation:'revoke',exchange_id:x.exchange_id}));await assert.rejects(h.call(h.sb,read(x.exchange_id,r.delivery_id)),/DENIED/);assert.deepEqual(await h.call(h.sa,h.send(x.exchange_id)),r);assert.equal((await h.call(h.sa,status(x.exchange_id,r.delivery_id))).consent_state,'revoked');
});
test('peer session revoked midflight, changed peer enrollment, and aged observation cannot create an original',async t=>{
  const h=setup(t),id=await h.ready();h.afterObservation(()=>h.revokeSession(h.sb));await assert.rejects(h.call(h.sa,h.send(id)),/UNAUTHENTICATED/);assert.deepEqual(h.counts(),[1,0,0,0]);h.reconnectB();await h.joinB();
  h.afterObservation(()=>h.advance(10001));await assert.rejects(h.call(h.sa,h.send(id)),/OBSERVATION_EXPIRED/);assert.deepEqual(h.counts(),[1,0,0,0]);
  h.setRoom(b,{revision:2});await assert.rejects(h.call(h.sa,h.send(id)),/ROOM_CHANGED/);h.setRoom(b);assert.equal((await h.call(h.sa,h.send(id))).state,'delivered');
});
test('final session fence rolls back transport, consent and receipt atomically',async t=>{
  const h=setup(t),id=await h.ready();h.afterObservation(()=>h.failCommit(true));await assert.rejects(h.call(h.sa,h.send(id)),/AUTH_COMMIT_REVOKED/);h.failCommit(false);assert.deepEqual(h.counts(),[1,0,0,0]);
  const r=await h.call(h.sa,h.send(id));assert.equal(r.state,'delivered');assert.deepEqual(h.counts(),[1,1,1,1]);h.setRoom(b,{revision:2});await assert.rejects(h.call(h.sb,read(id,r.delivery_id)),/ROOM_CHANGED/);h.setRoom(b);h.advance(90000);await assert.rejects(h.call(h.sb,read(id,r.delivery_id)),/DENIED/);assert.deepEqual(await h.call(h.sa,h.send(id)),r);
});
test('concurrent exact original yields one receipt and concurrent peer re-enrollment invalidates the phase',async t=>{
  const h=setup(t),id=await h.ready(),cmd=h.send(id);
  const [a,b]=await Promise.all([h.call(h.sa,cmd),h.call(h.sa,cmd)]);assert.deepEqual(a,b);assert.deepEqual(h.counts(),[1,1,1,1]);
  h.afterObservation(async()=>{h.reconnectB();await h.joinB();});
  await assert.rejects(h.call(h.sb,h.send(id,2,'message-1',{kind:'accept',reason:'Accept'})),/CHANGED/);
  assert.deepEqual(h.counts(),[1,1,1,1]);assert.equal((await h.call(h.sb,h.send(id,2,'message-1',{kind:'accept',reason:'Accept'}))).state,'delivered');
});
test('scoped inbox exposes only delivered metadata and supports cursor and revocation',async t=>{
  const h=setup(t),id=await h.ready(),r=await h.call(h.sa,h.send(id));
  const inbox=(after_sequence=0)=>({operation:'inbox',exchange_id:id,after_sequence});
  assert.deepEqual(await h.call(h.sa,inbox()),{entries:[],next_after_sequence:null});
  const found=await h.call(h.sb,inbox());assert.equal(found.entries.length,1);assert.equal(found.entries[0].delivery_id,r.delivery_id);assert.equal(found.entries[0].kind,'request');assert.ok(!('payload' in found.entries[0]));
  assert.deepEqual(await h.call(h.sb,inbox(1)),{entries:[],next_after_sequence:null});await assert.rejects(h.call(h.sc,inbox()),/DENIED/);
  h.afterObservation(()=>h.call(h.sa,{operation:'revoke',exchange_id:id}));await assert.rejects(h.call(h.sb,inbox()),/DENIED/);
});

test('historical delivery receipt preserves original while reporting effective consent after expiry',async t=>{
  const h=setup(t),id=await h.ready(),r=await h.call(h.sa,h.send(id));
  assert.deepEqual(await h.call(h.sa,status(id,r.delivery_id)),{receipt:r,consent_state:'active'});
  h.advance(spec.expires_at_ms-1000);assert.deepEqual(await h.call(h.sa,status(id,r.delivery_id)),{receipt:r,consent_state:'expired'});
  await assert.rejects(h.call(h.sb,read(id,r.delivery_id)),/DENIED/);
  h.reopen();assert.deepEqual(await h.call(h.sa,status(id,r.delivery_id)),{receipt:r,consent_state:'expired'});
  await h.call(h.sa,{operation:'revoke',exchange_id:id});assert.deepEqual(await h.call(h.sa,status(id,r.delivery_id)),{receipt:r,consent_state:'revoked'});
});

test('connected authority is rechecked at commit and retained on the original', async t => {
  const h=setup(t), exchange=await h.ready(), request=h.send(exchange);
  let current=true, eligible=true, admissions=0;
  const connected={installation_id:'installation',bot_id:'bot',permit_id:H('permit'),assertCurrent(){
    assert.ok(current, 'REVOKED_AFTER_OBSERVATION');
  },async admitFreshRequest(){ admissions++; assert.ok(eligible); }};
  h.afterObservation(()=>{ current=false; });
  await assert.rejects(h.call(h.sa,request,connected),/REVOKED_AFTER_OBSERVATION/);
  assert.deepEqual(h.counts(),[1,0,0,0]);
  current=true;
  const receipt=await h.call(h.sa,request,connected);
  eligible=false;
  assert.deepEqual(await h.call(h.sa,request,connected),receipt);
  assert.equal(admissions,2);
  await assert.rejects(h.call(h.sa,request),/ORIGINAL_CONFLICT/);
  await assert.rejects(h.call(h.sa,request,{...connected,installation_id:'other'}),/ORIGINAL_CONFLICT/);
  assert.deepEqual(h.counts(),[1,1,1,1]);
});
