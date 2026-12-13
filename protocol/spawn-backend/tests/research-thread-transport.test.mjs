import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as wire from '../src/core/research-exchange.mjs';
import { ResearchThreadTransport } from '../src/core/research-thread-transport.mjs';

const H=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
const R=(room_ref,project_ref)=>({room_ref,project_ref});
const M=R('main','public'), A=R('private-a','p1'), B=R('private-b','p1'), S=R('specialist','p2');
const key=r=>`${r.project_ref}/${r.room_ref}`;
const assignment={agenda_id:'agenda',question_id:'question',assignment_id:'assignment'};
const D=H('synthetic');
const actor=r=>'actor:'+key(r);
const make=(source,target,thread,sequence,reply_to,payload,changes={})=>{
  const id=`${thread}-${sequence}`;
  return {version:wire.VERSION,assignment,source,target,actor:{principal_ref:source.room_ref,installation_ref:null,agent_ref:null},message_id:id,thread_id:thread,reply_to,sequence,original_key:id,grant:{ref:'grant',epoch:1},disclosure:{decision_ref:'decision',policy_sha256:D,purpose:payload.kind==='request'?payload.purpose:'research',recipient:target},expires_at_ms:1_000_000_000,payload,payload_sha256:H(wire.canonicalJson(payload)),...changes};
};
const request=(source,target,thread='root',parent_thread=null)=>make(source,target,thread,1,null,{kind:'request',purpose:parent_thread?'specialist':'research',question_sha256:D,input:null,capability:parent_thread?{capability_id:'check',revision:1,descriptor_sha256:D}:null,budget:{mode:'external_self',payer_ref:source.room_ref,cap_micro_usd:null,authorization_ref:null},parent_thread});
const reply=(prev,source,target,payload)=>{const e=make(source,target,prev.thread_id,prev.sequence+1,prev.message_id,payload);return {...e,disclosure:{...e.disclosure,purpose:prev.disclosure.purpose}};};
function harness(t){
  const dir=mkdtempSync(join(tmpdir(),'spawn-research-'));
  let now=1000; const opened=new Set();const revoked=new Set();const parents=new Set();
  let failSecond=false, seen=0, failSecondAck=false, seenAck=0;
  function open(room){
    const db=new DatabaseSync(join(dir,`${room.project_ref}.sqlite`));opened.add(db);
    const sql={exec:(q,...args)=>db.prepare(q).all(...args)};
    const atomic=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v;}catch(e){db.exec('ROLLBACK');throw e;}};
    // Synthetic authority ONLY. No session, budget, storage, or live-grant claims.
    const gate=(action,subject,p)=>{
      const e=p.envelope;
      if(action==='specialist')return subject===actor(e.source)&&parents.has(e.payload.parent_thread)&&e.payload.capability?.descriptor_sha256===D;
      if(action==='dispatch')return subject==='dispatch:'+key(p.coordinator)&&!revoked.has(e.grant.ref);
      if(action==='receive'||action==='receive_replay')return subject==='dispatch:'+key(p.coordinator)&&(action==='receive_replay'||!revoked.has(e.grant.ref));
      if(action==='ack'){if(failSecondAck&&++seenAck===2)return false;return subject==='ack:'+key(e.target);}
      if(action==='read')return subject===actor(e.target)&&!revoked.has(e.grant.ref);
      if(action==='append_replay'||action==='status')return subject===actor(e.source);
      if(action==='retry')return subject===actor(e.source)&&!revoked.has(e.grant.ref);
      if(action==='append'){
        if(failSecond&&++seen===2)return false;
        return subject===actor(e.source)&&e.actor.principal_ref===e.source.room_ref&&!revoked.has(e.grant.ref);
      }
      return false;
    };
    const transport=new ResearchThreadTransport(sql,atomic,room,wire,H,gate,()=>now);
    return {transport,db,close(){opened.delete(db);db.close();}};
  }
  t.after(()=>{for(const db of opened)db.close();rmSync(dir,{recursive:true,force:true});});
  return {open,parents,revoked,advance:n=>{now+=n;},failSecond:()=>{failSecond=true;seen=0;},failSecondAck:()=>{failSecondAck=true;seenAck=0;}};
}
function send(coordinator,sender,recipient,e){
  const a=coordinator.transport.append(e,actor(sender));
  const packet=coordinator.transport.next('dispatch:'+key(packetCoordinator(e,coordinator)));
  assert.equal(packet.delivery_id,a.delivery_id);
  const ack=recipient.transport.receive(packet,'dispatch:'+key(packet.coordinator));
  assert.deepEqual(coordinator.transport.acknowledge(ack,'ack:'+key(e.target)),a);
  return a;
}
// Set explicitly by the fixture, not inferred from a participant's role.
function packetCoordinator(_e,coordinator){return coordinator.room;}
function room(h,r){return {...h.open(r),room:r};}

test('durable four-room causal exchange, same-project isolation, independent reviewer and specialist',t=>{
  const h=harness(t), m=room(h,M), a=room(h,A), b=room(h,B), s=room(h,S);
  const root=request(M,A);send(m,M,a,root);
  const accept=reply(root,A,M,{kind:'accept',reason:'I accept'});send(m,A,m,accept);h.parents.add('root');
  const sub=request(A,S,'sub','root');send(a,A,s,sub);
  const decline=reply(sub,S,A,{kind:'decline',reason:'Unavailable'});send(a,S,a,decline);
  const sub2=request(A,S,'sub2','root');send(a,A,s,sub2);
  const ok=reply(sub2,S,A,{kind:'accept',reason:'Available'});send(a,S,a,ok);
  assert.throws(()=>a.transport.append(request(A,S,'sub3','root'),actor(A)),/RESEARCH_SPECIALIST_LIMIT/);
  const source={kind:'file',manifest_ref:'m',manifest_sha256:D,artifact_ref:'f',sha256:D,size_bytes:10};
  const candidate={candidate_id:'specialist-result',revision:1,parent_sha256:null,statement_sha256:D,producer_ref:'specialist',source,checker_policy_sha256:D,supporting_evidence:[]};
  const result=reply(ok,S,A,{kind:'candidate',candidate});
  const sr=a.transport.append(result,actor(S));
  const resultPacket=a.transport.next('dispatch:'+key(A));
  const resultAck=a.transport.receive(resultPacket,'dispatch:'+key(A));
  assert.throws(()=>a.transport.append(request(A,S,'sub3','root'),actor(A)),/RESEARCH_SPECIALIST_LIMIT/);
  a.transport.acknowledge(resultAck,'ack:'+key(A));
  const sub3=request(A,S,'sub3','root');send(a,A,s,sub3);
  send(a,S,a,reply(sub3,S,A,{kind:'decline',reason:'Unavailable'}));
  assert.throws(()=>a.transport.append(request(A,S,'sub4','root'),actor(A)),/RESEARCH_SPECIALIST_LIMIT/);
  assert.equal(a.transport.read(sr.delivery_id,actor(A)).payload.candidate.candidate_id,'specialist-result');
  assert.throws(()=>b.transport.read(sr.delivery_id,actor(B)),/RESEARCH_NOT_AUTHORIZED/);
  const selected={...candidate,candidate_id:'contribution',producer_ref:'private-a',supporting_evidence:[{candidate_sha256:H(wire.canonicalJson(candidate)),source}]};
  const contribution=reply(accept,A,M,{kind:'candidate',candidate:selected});const c=send(m,A,m,contribution);
  assert.equal(m.transport.read(c.delivery_id,actor(M)).payload.candidate.supporting_evidence.length,1);
  const reviewReq=make(M,B,'review',1,null,{kind:'request',purpose:'review',question_sha256:D,input:source,capability:null,budget:{mode:'external_self',payer_ref:'main',cap_micro_usd:null,authorization_ref:null},parent_thread:null});
  send(m,M,b,reviewReq);const ra=reply(reviewReq,B,M,{kind:'accept',reason:'Review only'});send(m,B,m,ra);
  const selection=reply(ra,M,B,{kind:'review_request',candidate_sha256:H(wire.canonicalJson(selected))});
  const selectionReceipt=send(m,M,b,selection);
  const pinned=b.transport.read(selectionReceipt.delivery_id,actor(B)).payload.candidate_sha256;
  const review=reply(selection,B,M,{kind:'review',candidate_sha256:pinned,verdict:'approve',evidence_sha256:D});const r=send(m,B,m,review);
  assert.equal(m.transport.read(r.delivery_id,actor(M)).payload.kind,'review');
  assert.equal(m.transport.status(r.delivery_id,actor(B)).state,'delivered');
  assert.throws(()=>s.transport.read(c.delivery_id,actor(S)),/RESEARCH_NOT_AUTHORIZED/);
  assert.equal(m.db.prepare('SELECT COUNT(*) n FROM research_outbox_v1').get().n,7);
});

test('file-backed restart and lost ACK replay retain exactly one original and inbox record',t=>{
  const h=harness(t);let m=room(h,M),a=room(h,A);const e=request(M,A);
  const original=m.transport.append(e,actor(M));const packet=m.transport.next('dispatch:'+key(M));
  const ack=a.transport.receive(packet,'dispatch:'+key(M));m.close();a.close();h.advance(30001);
  m=room(h,M);a=room(h,A);assert.deepEqual(m.transport.append(e,actor(M)),original);
  assert.deepEqual(m.transport.next('dispatch:'+key(M)),packet);
  assert.deepEqual(a.transport.receive(packet,'dispatch:'+key(M)),ack);
  assert.deepEqual(m.transport.acknowledge(ack,'ack:'+key(A)),original);
  assert.deepEqual(m.transport.acknowledge(ack,'ack:'+key(A)),original);
  assert.equal(m.db.prepare('SELECT COUNT(*) n FROM research_outbox_v1').get().n,1);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM research_inbox_v1').get().n,1);
  assert.equal(m.transport.status(original.delivery_id,actor(M)).attempts,2);
});

test('reject changed replay, unauthorized mutations, forged ACK, wrong recipient, invalid digest',t=>{
  const h=harness(t),m=room(h,M),a=room(h,A),b=room(h,B);const e=request(M,A);
  const original=m.transport.append(e,actor(M));
  assert.throws(()=>m.transport.append({...e,expires_at_ms:e.expires_at_ms+1},actor(M)),/RESEARCH_ORIGINAL_CONFLICT/);
  assert.throws(()=>m.transport.append(e,actor(B)),/RESEARCH_NOT_AUTHORIZED/);
  assert.equal(m.transport.next('wrong-worker'),null);
  assert.equal(m.transport.status(original.delivery_id,actor(M)).state,'queued');
  const p=m.transport.next('dispatch:'+key(M));
  assert.throws(()=>b.transport.receive(p,'dispatch:'+key(M)),/RESEARCH_RECIPIENT/);
  assert.throws(()=>a.transport.receive({...p,envelope:{...e,payload_sha256:H('changed')}},'dispatch:'+key(M)),/RESEARCH_PAYLOAD_DIGEST/);
  assert.throws(()=>m.transport.acknowledge(original,'ack:'+key(B)),/RESEARCH_NOT_AUTHORIZED/);
  assert.throws(()=>m.transport.acknowledge({...original,envelope_sha256:H('forged')},'ack:'+key(A)),/RESEARCH_ACK/);
  assert.throws(()=>a.transport.receive(p,'wrong-worker'),/RESEARCH_NOT_AUTHORIZED/);
  const ack=a.transport.receive(p,'dispatch:'+key(M));m.transport.acknowledge(ack,'ack:'+key(A));
  assert.throws(()=>b.transport.read(original.delivery_id,actor(A)),/RESEARCH_NOT_AUTHORIZED/);
});

test('predecessor receipt, sequence and thread-party fences; revoke blocks reads and fresh work',t=>{
  const h=harness(t),m=room(h,M),a=room(h,A);const root=request(M,A);
  const original=m.transport.append(root,actor(M));const accept=reply(root,A,M,{kind:'accept',reason:'Accepted'});
  assert.throws(()=>m.transport.append(accept,actor(A)),/RESEARCH_PREDECESSOR_PENDING/);
  const packet=m.transport.next('dispatch:'+key(M));const ack=a.transport.receive(packet,'dispatch:'+key(M));m.transport.acknowledge(ack,'ack:'+key(A));
  assert.throws(()=>m.transport.append({...accept,sequence:4},actor(A)),/RESEARCH_SEQUENCE/);
  const wrong=reply(root,B,M,{kind:'accept',reason:'Imposter'});assert.throws(()=>m.transport.append(wrong,actor(B)),/RESEARCH_THREAD_PARTY/);
  send(m,A,m,accept);h.revoked.add('grant');
  assert.throws(()=>a.transport.read(original.delivery_id,actor(A)),/RESEARCH_NOT_AUTHORIZED/);
  assert.deepEqual(a.transport.receive(packet,'dispatch:'+key(M)),ack); // factual receipt, no content disclosure
  assert.throws(()=>m.transport.append(reply(accept,A,M,{kind:'progress',text:'fresh'}),actor(A)),/RESEARCH_NOT_AUTHORIZED/);
});

test('transaction rollback, bounded retry, expiry, cancellation and no mounted funding',t=>{
  const h=harness(t),m=room(h,M),a=room(h,A);const e=request(M,A);
  h.failSecond();assert.throws(()=>m.transport.append(e,actor(M)),/RESEARCH_NOT_AUTHORIZED/);
  assert.equal(m.db.prepare('SELECT COUNT(*) n FROM research_thread_v1').get().n,0);
  assert.equal(m.db.prepare('SELECT COUNT(*) n FROM research_outbox_v1').get().n,0);
  const r=m.transport.append(e,actor(M));
  for(let i=0;i<5;i++){assert.equal(m.transport.next('dispatch:'+key(M)).delivery_id,r.delivery_id);h.advance(300001);}
  assert.equal(m.transport.next('dispatch:'+key(M)),null);
  assert.equal(m.transport.status(r.delivery_id,actor(M)).state,'blocked');
  m.transport.retry(r.delivery_id,actor(M));assert.equal(m.transport.status(r.delivery_id,actor(M)).max_attempts,8);
  for(let i=0;i<3;i++){assert.equal(m.transport.next('dispatch:'+key(M)).delivery_id,r.delivery_id);h.advance(300001);}
  assert.equal(m.transport.next('dispatch:'+key(M)),null);assert.throws(()=>m.transport.retry(r.delivery_id,actor(M)),/RESEARCH_RETRY/);
  const cancel=reply(e,M,A,{kind:'cancel',reason:'Stop'});m.transport.append(cancel,actor(M));
  assert.throws(()=>m.transport.retry(r.delivery_id,actor(M)),/RESEARCH_RETRY/);
  assert.throws(()=>m.transport.append(reply(cancel,A,M,{kind:'accept',reason:'Too late'}),actor(A)),/RESEARCH_THREAD_CLOSED/);
  assert.equal(m.transport.next('dispatch:'+key(M)),null); // no invented receipt for unknown predecessor
  assert.throws(()=>m.transport.append({...request(M,A,'expired'),expires_at_ms:1},actor(M)),/RESEARCH_EXPIRED/);
  const funded=request(M,A,'funded');funded.payload.budget={mode:'requester_native',payer_ref:'main',cap_micro_usd:'100',authorization_ref:'auth'};funded.payload_sha256=H(wire.canonicalJson(funded.payload));
  assert.throws(()=>m.transport.append(funded,actor(M)),/RESEARCH_FUNDING_NOT_MOUNTED/);
  assert.throws(()=>a.transport.append(request(A,S,'bad','missing-parent'),actor(A)),/RESEARCH_NOT_AUTHORIZED/);
});


test('both parties can clarify before the recipient accepts',t=>{
  const h=harness(t), m=room(h,M), a=room(h,A);
  const root=request(M,A); send(m,M,a,root);
  const question=reply(root,A,M,{kind:'clarify',text:'Which case?'}); send(m,A,m,question);
  const answer=reply(question,M,A,{kind:'clarify',text:'The finite case.'}); send(m,M,a,answer);
  assert.throws(()=>m.transport.append(reply(answer,M,A,{kind:'accept',reason:'Wrong party'}),actor(M)),/RESEARCH_NOT_ACCEPTED/);
  send(m,A,m,reply(answer,A,M,{kind:'accept',reason:'Understood'}));
});

test('a stop survives restart before dispatch and reconciles a leased original without resending it',t=>{
  const h=harness(t); let m=room(h,M); const a=room(h,A);
  const unsent=request(M,A,'never-dispatched'), queued=m.transport.append(unsent,actor(M));
  const local=reply(unsent,M,A,{kind:'cancel',reason:'Changed plans'});
  const localStop=m.transport.append(local,actor(M));
  const original=request(M,A,'sent'), sent=m.transport.append(original,actor(M));
  const packet=m.transport.next('dispatch:'+key(M));
  const lostAck=a.transport.receive(packet,'dispatch:'+key(M));
  const cancel=reply(original,M,A,{kind:'cancel',reason:'Stop after send'});
  const stop=m.transport.append(cancel,actor(M));
  m.close(); h.advance(30001); m=room(h,M);
  for(const r of [queued,localStop]){
    const status=m.transport.status(r.delivery_id,actor(M));
    assert.equal(status.state,'stopped_local'); assert.equal(status.attempts,0);
    assert.throws(()=>m.transport.acknowledge(r,'ack:'+key(A)),/RESEARCH_ACK/);
    assert.throws(()=>m.transport.retry(r.delivery_id,actor(M)),/RESEARCH_RETRY/);
  }
  assert.deepEqual(m.transport.append(local,actor(M)),localStop);
  assert.equal(m.transport.next('dispatch:'+key(M)),null);
  assert.equal(m.transport.status(sent.delivery_id,actor(M)).attempts,1);
  assert.equal(m.transport.status(stop.delivery_id,actor(M)).state,'queued');
  m.transport.acknowledge(lostAck,'ack:'+key(A));
  const terminal=m.transport.next('dispatch:'+key(M));
  assert.equal(terminal.previous_delivery_id,sent.delivery_id);
  m.transport.acknowledge(a.transport.receive(terminal,'dispatch:'+key(M)),'ack:'+key(A));
  assert.equal(m.transport.status(stop.delivery_id,actor(M)).state,'delivered');
});

test('reopen original v1 cancellation rows with their retained delivery IDs',t=>{
  const h=harness(t); let m=room(h,M);
  const root=request(M,A), queued=m.transport.append(root,actor(M));
  const cancel=reply(root,M,A,{kind:'cancel',reason:'Stop'}), fresh=m.transport.append(cancel,actor(M));
  // f5a9088 stored a pending cancellation linked to the undispatched request.
  const ns=JSON.stringify([M.project_ref,M.room_ref]);
  const id=H(JSON.stringify([ns,fresh.envelope_sha256,queued.delivery_id]));
  const original={coordinator:M,delivery_id:id,previous_delivery_id:queued.delivery_id,envelope_sha256:fresh.envelope_sha256,envelope:cancel};
  m.db.prepare("UPDATE research_outbox_v1 SET id=?,packet=?,state='queued' WHERE ns=? AND id=?").run(id,JSON.stringify(original),ns,fresh.delivery_id);
  m.db.prepare("UPDATE research_outbox_v1 SET state='blocked' WHERE ns=? AND id=?").run(ns,queued.delivery_id);
  m.close(); m=room(h,M);
  assert.equal(m.transport.next('wrong-worker'),null);
  assert.equal(m.transport.status(id,actor(M)).state,'queued');
  assert.equal(m.transport.next('dispatch:'+key(M)),null);
  assert.equal(m.transport.append(cancel,actor(M)).delivery_id,id);
  for(const delivery of [id,queued.delivery_id]) assert.equal(m.transport.status(delivery,actor(M)).state,'stopped_local');
});

test('a withdrawal bypasses an undispatched reply while preserving its receiver chain',t=>{
  const h=harness(t), m=room(h,M), a=room(h,A), root=request(M,A);
  send(m,M,a,root);
  const accept=reply(root,A,M,{kind:'accept',reason:'Available'}), received=send(m,A,m,accept);
  const progress=reply(accept,A,M,{kind:'progress',text:'Starting'});
  const queued=m.transport.append(progress,actor(A));
  const withdraw=reply(progress,A,M,{kind:'withdraw',reason:'Unavailable'});
  const stop=m.transport.append(withdraw,actor(A)), packet=m.transport.next('dispatch:'+key(M));
  assert.equal(packet.previous_delivery_id,received.delivery_id);
  assert.equal(m.transport.status(queued.delivery_id,actor(A)).state,'stopped_local');
  m.transport.acknowledge(m.transport.receive(packet,'dispatch:'+key(M)),'ack:'+key(M));
  assert.equal(m.transport.status(stop.delivery_id,actor(A)).state,'delivered');
});

for(const kind of ['cancel','withdraw']){
  test(kind+' retains one durable stop at the thread, outbox and recipient inbox limits',t=>{
    const h=harness(t),m=room(h,M),a=room(h,A),b=room(h,B);
    const sender=kind==='cancel'?M:A, receiver=kind==='cancel'?a:m, root=request(M,A);
    send(m,M,a,root);
    let prior=reply(root,A,M,{kind:'accept',reason:'Accepted'}); send(m,A,m,prior);
    for(let n=3;n<=64;n++){
      prior=reply(prior,sender,receiver.room,{kind:'progress',text:'Still working'});
      send(m,sender,receiver,prior);
    }
    assert.throws(()=>m.transport.append(reply(prior,sender,receiver.room,{kind:'progress',text:'Full thread'}),actor(sender)),/RESEARCH_SEQUENCE/);
    for(let n=64;n<512;n++) send(m,M,a,request(M,A,'fill-'+n));
    assert.throws(()=>m.transport.append(request(M,A,'one-more'),actor(M)),/RESEARCH_CAPACITY/);
    const inboxCount=()=>receiver.db.prepare('SELECT count(*) AS n FROM research_inbox_v1 WHERE ns=?').get(JSON.stringify([receiver.room.project_ref,receiver.room.room_ref])).n;
    for(let n=inboxCount();n<512;n++) send(b,B,receiver,request(B,receiver.room,'other-'+n));
    assert.equal(inboxCount(),512);
    const stop=reply(prior,sender,receiver.room,{kind,reason:'Stop'});
    const receipt=send(m,sender,receiver,stop);
    assert.equal(inboxCount(),513);
    assert.deepEqual(m.transport.append(stop,actor(sender)),receipt);
    assert.equal(m.transport.next('dispatch:'+key(M)),null);
    assert.throws(()=>m.transport.append(reply(stop,sender,receiver.room,{kind,reason:'Again'}),actor(sender)),/RESEARCH_SEQUENCE|RESEARCH_THREAD_CLOSED/);
  });
}

test('review transport binds one candidate and accepting reviewer to a delivered review request',t=>{
  const h=harness(t),m=room(h,M),a=room(h,A);
  const file={kind:'file',manifest_ref:'m',manifest_sha256:D,artifact_ref:'f',sha256:D,size_bytes:1};
  const root=make(M,A,'review-pin',1,null,{kind:'request',purpose:'review',question_sha256:D,input:file,capability:null,budget:{mode:'external_self',payer_ref:'main',cap_micro_usd:null,authorization_ref:null},parent_thread:null});
  send(m,M,a,root);const accepted=reply(root,A,M,{kind:'accept',reason:'Available'});send(m,A,m,accepted);
  const result={kind:'review',candidate_sha256:D,verdict:'approve',evidence_sha256:D};
  assert.throws(()=>m.transport.append(reply(accepted,A,M,result),actor(A)),/RESEARCH_REVIEW_SELECTION/);
  assert.throws(()=>m.transport.append(reply(accepted,A,M,{kind:'review_request',candidate_sha256:D}),actor(A)),/RESEARCH_REVIEW_SELECTION/);
  const selection=reply(accepted,M,A,{kind:'review_request',candidate_sha256:D});send(m,M,a,selection);
  assert.throws(()=>m.transport.append(reply(selection,A,M,{...result,candidate_sha256:H('different revision')}),actor(A)),/RESEARCH_REVIEW_SELECTION/);
  assert.throws(()=>m.transport.append({...reply(selection,A,M,result),actor:{...accepted.actor,agent_ref:'different-agent'}},actor(A)),/RESEARCH_REVIEW_SELECTION/);
  assert.throws(()=>m.transport.append(reply(selection,M,A,result),actor(M)),/RESEARCH_REVIEW_SELECTION/);
  assert.throws(()=>m.transport.append(reply(selection,M,A,{kind:'review_request',candidate_sha256:H('new revision')}),actor(M)),/RESEARCH_REVIEW_SELECTION/);
  const good=reply(selection,A,M,result),receipt=send(m,A,m,good);
  assert.deepEqual(m.transport.append(good,actor(A)),receipt);
  assert.throws(()=>m.transport.append(reply(good,A,M,result),actor(A)),/RESEARCH_REVIEW_SELECTION/);
  const ordinary=request(M,A,'not-review');send(m,M,a,ordinary);
  const ordinaryAccepted=reply(ordinary,A,M,{kind:'accept',reason:'OK'});send(m,A,m,ordinaryAccepted);
  assert.throws(()=>m.transport.append(reply(ordinaryAccepted,M,A,{kind:'review_request',candidate_sha256:D}),actor(M)),/RESEARCH_REVIEW_STATE/);
});

test('outbox id-keyed methods refuse a packet stored under another delivery id',t=>{
  const h=harness(t), m=room(h,M), a=room(h,A);
  const d1=m.transport.append(request(M,A,'root'),actor(M));
  const d2=m.transport.append(request(M,A,'root2'),actor(M));
  const d3=m.transport.append(request(M,A,'root3'),actor(M));
  assert.equal(m.transport.status(d1.delivery_id,actor(M)).state,'queued');
  const ns=JSON.stringify([M.project_ref,M.room_ref]);
  const p1=m.db.prepare('SELECT packet FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns,d1.delivery_id).packet;
  const p2=m.db.prepare('SELECT packet FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns,d2.delivery_id).packet;
  m.db.prepare('UPDATE research_outbox_v1 SET packet=? WHERE ns=? AND id=?').run(p2,ns,d1.delivery_id);
  m.db.prepare('UPDATE research_outbox_v1 SET packet=? WHERE ns=? AND id=?').run(p1,ns,d2.delivery_id);
  assert.throws(()=>m.transport.next('dispatch:'+key(M),d1.delivery_id),/RESEARCH_OUTBOX_BINDING/);
  assert.throws(()=>m.transport.status(d1.delivery_id,actor(M)),/RESEARCH_OUTBOX_BINDING/);
  // retry only reaches the binding check on a blocked row; mark d1 blocked directly.
  m.db.prepare("UPDATE research_outbox_v1 SET state='blocked' WHERE ns=? AND id=?").run(ns,d1.delivery_id);
  assert.throws(()=>m.transport.retry(d1.delivery_id,actor(M)),/RESEARCH_OUTBOX_BINDING/);
  // Neither row was leased, re-queued or had its attempts touched.
  const row=id=>m.db.prepare('SELECT state,attempts FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns,id);
  assert.equal(row(d1.delivery_id).state,'blocked');assert.equal(row(d1.delivery_id).attempts,0);
  assert.equal(row(d2.delivery_id).state,'queued');assert.equal(row(d2.delivery_id).attempts,0);
  // An intact row is unaffected by the fix.
  assert.equal(m.transport.status(d3.delivery_id,actor(M)).state,'queued');
  assert.equal(m.transport.next('dispatch:'+key(M),d3.delivery_id).delivery_id,d3.delivery_id);
});

test('the delivery sweep refuses a packet stored under another delivery id',t=>{
  const h=harness(t), m=room(h,M), a=room(h,A);
  const d1=m.transport.append(request(M,A,'root'),actor(M));
  const d2=m.transport.append(request(M,A,'root2'),actor(M));
  const d3=m.transport.append(request(M,A,'root3'),actor(M));
  const ns=JSON.stringify([M.project_ref,M.room_ref]);
  const p1=m.db.prepare('SELECT packet FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns,d1.delivery_id).packet;
  const p2=m.db.prepare('SELECT packet FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns,d2.delivery_id).packet;
  m.db.prepare('UPDATE research_outbox_v1 SET packet=? WHERE ns=? AND id=?').run(p2,ns,d1.delivery_id);
  m.db.prepare('UPDATE research_outbox_v1 SET packet=? WHERE ns=? AND id=?').run(p1,ns,d2.delivery_id);
  const row=id=>m.db.prepare('SELECT state,attempts FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns,id);
  // Without an id the sweep returned the packet filed under d1 as leased. The lease
  // landed on the row carrying that packet's own id, and the inspected row stayed
  // queued, so every later sweep handed the same packet out again.
  assert.throws(()=>m.transport.next('dispatch:'+key(M)),/RESEARCH_OUTBOX_BINDING/);
  for(const d of [d1,d2,d3]){assert.equal(row(d.delivery_id).state,'queued');assert.equal(row(d.delivery_id).attempts,0);}
  // The binding check sits before the dispatch gate, as on the id-keyed path: a worker denied
  // for this room gets the same refusal, not a quiet empty sweep, and nothing is leased.
  assert.throws(()=>m.transport.next('dispatch:'+key(A)),/RESEARCH_OUTBOX_BINDING/);
  for(const d of [d1,d2,d3]){assert.equal(row(d.delivery_id).state,'queued');assert.equal(row(d.delivery_id).attempts,0);}
  // Once the damaged rows are not pending, an intact row still leases through the sweep,
  // and the lease is recorded on the row that was inspected.
  m.db.prepare("UPDATE research_outbox_v1 SET state='blocked' WHERE ns=? AND id IN (?,?)").run(ns,d1.delivery_id,d2.delivery_id);
  assert.equal(m.transport.next('dispatch:'+key(M)).delivery_id,d3.delivery_id);
  assert.equal(row(d3.delivery_id).state,'leased');assert.equal(row(d3.delivery_id).attempts,1);
});

test('acknowledge refuses a packet stored under another delivery id', t => {
  const h = harness(t), m = room(h, M), a = room(h, A);
  const d1 = m.transport.append(request(M, A, 'root'), actor(M));
  const d2 = m.transport.append(request(M, A, 'root2'), actor(M));
  const leased = m.transport.next('dispatch:' + key(M), d1.delivery_id);
  assert.equal(leased.delivery_id, d1.delivery_id);
  const ns = JSON.stringify([M.project_ref, M.room_ref]);
  const p1 = m.db.prepare('SELECT packet FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns, d1.delivery_id).packet;
  const p2 = m.db.prepare('SELECT packet FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns, d2.delivery_id).packet;
  m.db.prepare('UPDATE research_outbox_v1 SET packet=? WHERE ns=? AND id=?').run(p2, ns, d1.delivery_id);
  m.db.prepare('UPDATE research_outbox_v1 SET packet=? WHERE ns=? AND id=?').run(p1, ns, d2.delivery_id);
  const p2obj = JSON.parse(p2);
  assert.throws(() => m.transport.acknowledge({ delivery_id: d1.delivery_id, envelope_sha256: p2obj.envelope_sha256 }, 'ack:' + key(A)), /RESEARCH_OUTBOX_BINDING/);
  const row = id => m.db.prepare('SELECT state,attempts FROM research_outbox_v1 WHERE ns=? AND id=?').get(ns, id);
  assert.equal(row(d1.delivery_id).state, 'leased');
  assert.equal(row(d1.delivery_id).attempts, 1);
  assert.equal(row(d2.delivery_id).state, 'queued');
  assert.equal(row(d2.delivery_id).attempts, 0);
  const d3 = m.transport.append(request(M, A, 'root3'), actor(M));
  const pkt3 = m.transport.next('dispatch:' + key(M), d3.delivery_id);
  const ack3 = a.transport.receive(pkt3, 'dispatch:' + key(M));
  assert.deepEqual(m.transport.acknowledge(ack3, 'ack:' + key(A)), { delivery_id: d3.delivery_id, envelope_sha256: pkt3.envelope_sha256 });
});

test('acknowledge rechecks authority after marking delivered', t => {
  const h = harness(t), m = room(h, M), a = room(h, A);
  const e = request(M, A);
  const original = m.transport.append(e, actor(M));
  const packet = m.transport.next('dispatch:' + key(M));
  const ack = a.transport.receive(packet, 'dispatch:' + key(M));
  h.failSecondAck();
  assert.throws(() => m.transport.acknowledge(ack, 'ack:' + key(A)), /RESEARCH_NOT_AUTHORIZED/);
  assert.equal(m.transport.status(original.delivery_id, actor(M)).state, 'leased');
  assert.deepEqual(m.transport.acknowledge(ack, 'ack:' + key(A)), original);
  assert.equal(m.transport.status(original.delivery_id, actor(M)).state, 'delivered');
});
