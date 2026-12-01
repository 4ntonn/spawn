import { DatabaseSync } from 'node:sqlite';
import * as wire from './research-exchange.mjs';
import { ResearchThreadTransport } from './research-thread-transport.mjs';
import { ConversationJournal, hash, one, require, endpointKey } from './offline-conversation.mjs';

const eq = (a,b) => wire.canonicalJson(a)===wire.canonicalJson(b);
const stops = kind => ['cancel','withdraw'].includes(kind);
const integer = x => Number.isSafeInteger(x)&&x>=0;
const digest = x => typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const identity = x => typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(x);
function researchRef(raw){const r=JSON.parse(wire.canonicalJson(raw));require(r&&Object.keys(r).length===4&&digest(r.delivery_id)&&digest(r.envelope_sha256)&&[r.coordinator,r.target].every(e=>e&&Object.keys(e).length===2&&identity(e.project_ref)&&identity(e.room_ref)),'OFFLINE_OBSERVATION_CHANGED');return r;}
function researchResult(ref,status,reason){const binding={delivery_id:ref.delivery_id,envelope_sha256:ref.envelope_sha256};return status==='APPLIED'?{...binding,status,receipt:binding}:{...binding,status,reason};}
function checkResearchObservation(ref,raw){const o=JSON.parse(wire.canonicalJson(raw));const status=o.status;require(status==='APPLIED'||status==='UNKNOWN'&&['NO_FINAL_EVIDENCE','EFFECT_PENDING','NATIVE_JOURNAL_UNAVAILABLE'].includes(o.reason)||status==='INACCESSIBLE'&&o.reason==='CURRENT_AUTHORITY_REQUIRED','OFFLINE_OBSERVATION_CHANGED');require(eq(o,researchResult(ref,status,o.reason)),'OFFLINE_OBSERVATION_CHANGED');return o;}
/** A single endpoint per independent SQLite file. No network, npm dependency,
 * credential, shared authority database or application-native storage import. */
export class SqliteWorkbenchStore {
  constructor(path,scope,now=Date.now){
    require(scope&&identity(scope.project_ref)&&identity(scope.room_ref),'OFFLINE_SCOPE');
    this.scope=Object.freeze({project_ref:scope.project_ref,room_ref:scope.room_ref});this.clock=now;
    this.db=new DatabaseSync(path);this.depth=0;this.closed=false;
    try{
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      this.sql={exec:(q,...p)=>{require(!this.closed,'OFFLINE_CLOSED');return this.db.prepare(q).all(...p);}};
      this.db.exec('CREATE TABLE IF NOT EXISTS offline_workbench_meta_v1(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS offline_workbench_cursor_v1(lane TEXT NOT NULL,thread TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(lane,thread));');
      this.pinPolicy('endpoint',this.scope);
    }catch(e){this.db.close();throw e;}
  }
  now(){const t=this.clock();require(integer(t)&&t<=Number.MAX_SAFE_INTEGER-86400000,'OFFLINE_CLOCK');return t;}
  atomic(fn){require(!this.closed,'OFFLINE_CLOSED');const level=this.depth,name='offline_'+level;this.db.exec(level?'SAVEPOINT '+name:'BEGIN IMMEDIATE');this.depth++;try{const result=fn();require(!result||typeof result!=='object'||!('then' in result),'OFFLINE_ASYNC_TRANSACTION');this.db.exec(level?'RELEASE '+name:'COMMIT');return result;}catch(e){if(level){this.db.exec('ROLLBACK TO '+name);this.db.exec('RELEASE '+name);}else this.db.exec('ROLLBACK');throw e;}finally{this.depth--;}}
  getMeta(key){return one(this.sql,'SELECT value FROM offline_workbench_meta_v1 WHERE key=?',key)?.value??null;}
  setMeta(key,value){this.sql.exec('INSERT INTO offline_workbench_meta_v1 VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key,value);}
  pinPolicy(key,value){this.atomic(()=>{const body=wire.canonicalJson(value),old=this.getMeta('pin:'+key);if(old!==null)require(old===body,'OFFLINE_POLICY_CHANGED');else this.setMeta('pin:'+key,body);});}
  draining(){return this.getMeta('draining')==='1';}
  setDraining(value){this.atomic(()=>this.setMeta('draining',value?'1':'0'));}
  /** Trusted internal query templates only. One next eligible thread, then
   * one next eligible original inside that thread. Both cursors persist. */
  fairRow(lane,table,where,params){
    require(this.depth>0,'OFFLINE_TRANSACTION_REQUIRED');require(['offline_conversation_outbox_v1','research_outbox_v1'].includes(table),'OFFLINE_QUEUE');
    const cursor=thread=>one(this.sql,'SELECT value FROM offline_workbench_cursor_v1 WHERE lane=? AND thread=?',lane,thread)?.value??'';
    const save=(thread,value)=>this.sql.exec('INSERT INTO offline_workbench_cursor_v1 VALUES(?,?,?) ON CONFLICT(lane,thread) DO UPDATE SET value=excluded.value',lane,thread,value);
    const last=cursor(''),q=`SELECT thread FROM ${table} WHERE (${where})`;
    const next=one(this.sql,q+' AND thread>? ORDER BY thread LIMIT 1',...params,last)??one(this.sql,q+' ORDER BY thread LIMIT 1',...params);
    if(!next)return null;
    const inside=cursor(next.thread),r=`SELECT id,thread FROM ${table} WHERE (${where}) AND thread=?`;
    const row=one(this.sql,r+' AND id>? ORDER BY id LIMIT 1',...params,next.thread,inside)??one(this.sql,r+' ORDER BY id LIMIT 1',...params,next.thread);
    require(row,'OFFLINE_QUEUE_CHANGED');save('',next.thread);save(next.thread,row.id);return row;
  }
  close(){require(this.depth===0,'OFFLINE_TRANSACTION_REQUIRED');if(!this.closed){this.db.close();this.closed=true;}}
}

/** Scheduler adapter over the published ResearchThreadTransport; never writes
 * its outbox/inbox state directly. Cross-store capacity stays retained. */
export class ResearchWorkbenchQueue {
  constructor(store,authority,authorizeObservation){this.store=store;this.sql=store.sql;this.scope=store.scope;this.ns=endpointKey(this.scope);this.authority=authority;this.authorizeObservation=authorizeObservation;
    require(typeof authority==='function'&&typeof authorizeObservation==='function','OFFLINE_AUTHORITY_REQUIRED');
    this.transport=new ResearchThreadTransport(this.sql,fn=>store.atomic(fn),this.scope,wire,hash,(action,subject,p)=>{
      if(store.draining()&&((action==='append'&&!stops(p.envelope.payload.kind))||action==='dispatch'||action==='retry'))return false;
      return authority(action,subject,p)===true;
    },()=>store.now(),'retained');
    this.sql.exec('CREATE TABLE IF NOT EXISTS offline_research_observations_v1(id TEXT PRIMARY KEY,body TEXT NOT NULL,due INTEGER NOT NULL)');
  }
  row(id){return one(this.sql,'SELECT packet,state,attempts,max_attempts,due,thread FROM research_outbox_v1 WHERE ns=? AND id=?',this.ns,id);}
  claim(subject){return this.store.atomic(()=>{if(this.store.draining())return null;const x=this.store.fairRow('research-send','research_outbox_v1',"ns=? AND state IN ('queued','leased') AND due<=?",[this.ns,this.store.now()]);if(!x)return null;const packet=this.transport.next(subject,x.id);if(!packet)return null;const current=this.row(x.id);return {packet,attempt:current.attempts,until:current.due};});}
  assertLease(lease,subject){return this.store.atomic(()=>{const row=this.row(lease.packet.delivery_id),p=lease.packet;require(row&&eq(JSON.parse(row.packet),p)&&row.state==='leased'&&row.attempts===lease.attempt&&row.due===lease.until&&row.due>this.store.now()&&p.envelope.expires_at_ms>this.store.now()&&!this.store.draining(),'OFFLINE_LEASE_STALE');const thread=one(this.sql,'SELECT body FROM research_thread_v1 WHERE ns=? AND thread=?',this.ns,row.thread);const state=JSON.parse(thread.body).state;require(!stops(state)||state===p.envelope.payload.kind,'OFFLINE_LEASE_STALE');require(this.authority('dispatch',subject,p)===true,'OFFLINE_NOT_AUTHORIZED');});}
  counts(){const r=one(this.sql,"SELECT count(*) retained,sum(CASE WHEN state NOT IN ('delivered','stopped_local') THEN 1 ELSE 0 END) unresolved,sum(CASE WHEN attempts>0 AND state NOT IN ('delivered','stopped_local') THEN 1 ELSE 0 END) uncertain FROM research_outbox_v1 WHERE ns=?",this.ns);return {retained:r.retained,unresolved:r.unresolved??0,uncertain:r.uncertain??0,charged:r.retained,capacity:512,retention:null};}
  nextObservation(subject){return this.store.atomic(()=>{const now=this.store.now(),x=this.store.fairRow('research-observe','research_outbox_v1',"ns=? AND attempts>0 AND state NOT IN ('delivered','stopped_local') AND NOT EXISTS(SELECT 1 FROM offline_research_observations_v1 obs WHERE obs.id=research_outbox_v1.id AND obs.due>?)",[this.ns,now]);if(!x)return null;const p=JSON.parse(this.row(x.id).packet);const ref={delivery_id:p.delivery_id,envelope_sha256:p.envelope_sha256,coordinator:p.coordinator,target:p.envelope.target};if(this.authorizeObservation('request',subject,ref)!==true)return null;
    this.saveObservation(x.id,researchResult(ref,'UNKNOWN','EFFECT_PENDING'),now+30000);return ref;});}
  saveObservation(id,body,due){this.sql.exec('INSERT INTO offline_research_observations_v1 VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,due=excluded.due',id,wire.canonicalJson(body),due);}
  /** Only a retained destination inbox row is positive evidence. Absence is
   * UNKNOWN, never a negative seal for the existing research wire. */
  observe(raw,subject){const ref=researchRef(raw);return this.store.atomic(()=>{require(eq(ref.target,this.scope),'OFFLINE_RECIPIENT');if(this.authorizeObservation('observe',subject,ref)!==true)return researchResult(ref,'INACCESSIBLE','CURRENT_AUTHORITY_REQUIRED');const row=one(this.sql,'SELECT packet FROM research_inbox_v1 WHERE ns=? AND id=?',this.ns,ref.delivery_id);if(!row)return researchResult(ref,'UNKNOWN','NO_FINAL_EVIDENCE');const p=JSON.parse(row.packet),e=wire.parseEnvelope(p.envelope);require(eq(e.target,this.scope)&&eq(p.coordinator,ref.coordinator)&&p.delivery_id===ref.delivery_id&&p.envelope_sha256===ref.envelope_sha256&&hash(wire.canonicalJson(e))===p.envelope_sha256&&hash(wire.canonicalJson(e.payload))===e.payload_sha256&&hash(JSON.stringify([endpointKey(p.coordinator),p.envelope_sha256,p.previous_delivery_id]))===p.delivery_id,'OFFLINE_OBSERVATION_CHANGED');if(this.authority('receive_replay',subject,p)!==true)return researchResult(ref,'INACCESSIBLE','CURRENT_AUTHORITY_REQUIRED');return researchResult(ref,'APPLIED');});}
  settle(raw,observation,subject){const ref=researchRef(raw);return this.store.atomic(()=>{const row=this.row(ref.delivery_id);require(row&&row.attempts>0,'OFFLINE_UNISSUED');const p=JSON.parse(row.packet);require(p.envelope_sha256===ref.envelope_sha256&&eq(p.coordinator,ref.coordinator)&&eq(p.envelope.target,ref.target),'OFFLINE_OBSERVATION_CHANGED');require(this.authority('ack',subject,p)===true,'OFFLINE_NOT_AUTHORIZED');const o=checkResearchObservation(ref,observation);if(row.state==='delivered')return 'APPLIED';if(o.status==='APPLIED')this.transport.acknowledge(o.receipt,subject);this.saveObservation(ref.delivery_id,o,this.store.now()+30000);return o.status;});}
  recordRecoveryFailure(raw,subject){const ref=researchRef(raw);return this.store.atomic(()=>{const row=this.row(ref.delivery_id);require(row&&row.attempts>0,'OFFLINE_UNISSUED');const p=JSON.parse(row.packet);require(p.envelope_sha256===ref.envelope_sha256&&eq(p.coordinator,ref.coordinator)&&eq(p.envelope.target,ref.target)&&this.authorizeObservation('request',subject,ref)===true,'OFFLINE_NOT_AUTHORIZED');if(row.state!=='delivered')this.saveObservation(ref.delivery_id,researchResult(ref,'UNKNOWN','NATIVE_JOURNAL_UNAVAILABLE'),this.store.now()+30000);});}
  /** Exact existing transport original; status() independently authorizes
   * historical disclosure and validates the retained packet. No fresh work. */
  prepareRecovery(id,subject,serviceSubject){return this.store.atomic(()=>{
    const status=this.transport.status(id,subject),row=this.row(id),p=JSON.parse(row.packet);
    const ref=researchRef({delivery_id:p.delivery_id,envelope_sha256:p.envelope_sha256,coordinator:p.coordinator,target:p.envelope.target});
    require(eq({delivery_id:ref.delivery_id,envelope_sha256:ref.envelope_sha256},{delivery_id:status.delivery_id,envelope_sha256:status.envelope_sha256})&&eq(ref.coordinator,this.scope),'OFFLINE_OBSERVATION_CHANGED');
    if(status.state==='delivered'){require(status.attempts>0,'OFFLINE_UNISSUED');return {reference:ref,retained:researchResult(ref,'APPLIED')};}
    if(status.attempts===0)return {reference:ref,retained:researchResult(ref,'UNKNOWN','NO_FINAL_EVIDENCE')};
    if(this.authorizeObservation('request',serviceSubject,ref)!==true)return {reference:ref,retained:researchResult(ref,'INACCESSIBLE','CURRENT_AUTHORITY_REQUIRED')};
    return {reference:ref,retained:null};
  });}
  observation(id,subject){return this.store.atomic(()=>{
    const status=this.transport.status(id,subject),row=this.row(id),p=JSON.parse(row.packet),ref=researchRef({delivery_id:p.delivery_id,envelope_sha256:p.envelope_sha256,coordinator:p.coordinator,target:p.envelope.target});
    if(status.state==='delivered'){require(status.attempts>0,'OFFLINE_UNISSUED');return researchResult(ref,'APPLIED');}
    const observation=one(this.sql,'SELECT body FROM offline_research_observations_v1 WHERE id=?',id);
    if(!observation)return null;
    const result=checkResearchObservation(ref,JSON.parse(observation.body));
    require(result.status!=='APPLIED','OFFLINE_OBSERVATION_CHANGED');return result;
  });}
}

export class OfflineWorkspace {
  constructor(path,scope,authority,options={}){this.store=new SqliteWorkbenchStore(path,scope,options.now);try{this.conversation=new ConversationJournal(this.store,authority.conversation,options.conversation);this.research=new ResearchWorkbenchQueue(this.store,authority.research,authority.researchObservation);}catch(e){this.store.close();throw e;}}
  close(){this.store.close();}
}

/** Host-controlled synchronous worker. Each visit attempts at most one delivery
 * or receipt observation; no arbitrary callbacks, subprocesses or provider
 * requests run as conversation content. Distinct endpoint stores own receipts. */
export class OfflineWorker {
  constructor(control,peers,options={}){
    require(Array.isArray(peers)&&peers.length>0&&peers.length<=16,'OFFLINE_WORKER_LIMIT');this.control=control;this.maxVisits=options.maxVisits??16;require(integer(this.maxVisits)&&this.maxVisits>0&&this.maxVisits<=64,'OFFLINE_WORKER_LIMIT');
    this.peers=new Map();for(const peer of peers){const k=endpointKey(peer.workspace.store.scope);require(!this.peers.has(k)&&peer.workspace.store!==control,'OFFLINE_WORKER_SCOPE');this.peers.set(k,peer);}
    this.lanes=[...this.peers.keys()].sort().flatMap(key=>['conversation-send','research-send','conversation-observe','research-observe'].map(kind=>({key,kind})));
    control.pinPolicy('worker-lanes',this.lanes);if(control.draining())for(const p of this.peers.values())p.workspace.store.setDraining(true);
  }
  peer(scope){const p=this.peers.get(endpointKey(scope));require(p,'OFFLINE_DESTINATION_UNAVAILABLE');return p;}
  visit(lane){const from=this.peers.get(lane.key),{workspace:w,serviceSubject:s}=from;
    if(lane.kind==='conversation-send'){
      const lease=w.conversation.claim(s);if(!lease)return 'idle';let to;
      try{w.conversation.assertLease(lease,s);to=this.peer(lease.packet.reference.target);const o=to.workspace.conversation.receive(lease.packet,s);w.conversation.settle(lease.packet.reference.original_id,o,to.serviceSubject);return o.status;}catch{try{w.conversation.recordUnknown(lease,s);}catch{}return 'UNKNOWN';}
    }
    if(lane.kind==='research-send'){
      const lease=w.research.claim(s);if(!lease)return 'idle';const p=lease.packet;try{w.research.assertLease(lease,s);const to=this.peer(p.envelope.target),receipt=to.workspace.research.transport.receive(p,s);const ref={delivery_id:p.delivery_id,envelope_sha256:p.envelope_sha256,coordinator:p.coordinator,target:p.envelope.target};return w.research.settle(ref,{...receipt,status:'APPLIED',receipt},to.serviceSubject);}catch{return 'UNKNOWN';}
    }
    if(lane.kind==='conversation-observe'){
      const ref=w.conversation.nextObservation(s);if(!ref)return 'idle';try{const to=this.peer(ref.target),o=to.workspace.conversation.observe(ref,s);return w.conversation.settle(ref.original_id,o,to.serviceSubject).status;}catch{try{w.conversation.recordRecoveryFailure(ref.original_id,s);}catch{}return 'UNKNOWN';}
    }
    const ref=w.research.nextObservation(s);if(!ref)return 'idle';try{const to=this.peer(ref.target),o=to.workspace.research.observe(ref,s);return w.research.settle(ref,o,to.serviceSubject);}catch{try{w.research.recordRecoveryFailure(ref,s);}catch{}return 'UNKNOWN';}
  }
  tick(visits=this.maxVisits){require(integer(visits)&&visits>0&&visits<=this.maxVisits,'OFFLINE_WORKER_LIMIT');const outcomes={idle:0,APPLIED:0,ORIGINAL_NO_EFFECT:0,UNKNOWN:0,INACCESSIBLE:0,denied:0};
    for(let i=0;i<visits;i++){
      const lane=this.control.atomic(()=>{const at=Number(this.control.getMeta('worker-cursor')??0);require(integer(at)&&at<this.lanes.length,'OFFLINE_CURSOR');this.control.setMeta('worker-cursor',String((at+1)%this.lanes.length));return this.lanes[at];});
      if(this.control.draining()&&lane.kind.endsWith('-send')){outcomes.idle++;continue;}
      try{const result=this.visit(lane);outcomes[result]++;}catch{outcomes.denied++;}
    }return {visits,outcomes,...this.snapshot()};
  }
  snapshot(){const endpoints=[...this.peers.values()].map(({workspace:w})=>({scope:w.store.scope,conversation:w.conversation.counts(),research:w.research.counts()}));const unresolved=endpoints.reduce((n,e)=>n+e.conversation.unresolved+e.research.unresolved,0);return {draining:this.control.draining(),drained:unresolved===0,unresolved,endpoints};}
  drain(visits=this.maxVisits){this.control.setDraining(true);for(const p of this.peers.values())p.workspace.store.setDraining(true);return this.tick(visits);}
  resume(){for(const p of this.peers.values())p.workspace.store.setDraining(false);this.control.setDraining(false);}
  /** Explicit operator recovery. Only separately authorized cancellation may
   * request a recipient-side no-effect seal; observation never creates one. */
  reconcileConversation(source,id,subject,mode='observe',sealSubject=undefined){const from=this.peer(source),journal=from.workspace.conversation;const {reference:ref,retained}=journal.prepareRecovery(id,subject,mode);if(retained)return retained;let result,to;try{to=this.peer(ref.target);result=to.workspace.conversation.observe(ref,mode==='seal_if_uncommitted'?sealSubject:from.serviceSubject,mode);}catch{return journal.recordRecoveryFailure(id,subject);}try{return journal.settle(id,result,to.serviceSubject);}catch(error){if(error.message!=='OFFLINE_NOT_AUTHORIZED')throw error;return journal.recordRecoveryFailure(id,subject);}}
  /** Operator-initiated factual recovery of one research original. Does not
   * lease, retry, renew authority, or invent a negative seal. */
  reconcileResearch(source,id,subject){
    const from=this.peer(source),q=from.workspace.research;
    const {reference:ref,retained}=q.prepareRecovery(id,subject,from.serviceSubject);if(retained)return retained;
    try{
      const to=this.peer(ref.target),o=to.workspace.research.observe(ref,from.serviceSubject),status=q.settle(ref,o,to.serviceSubject);
      return status==='APPLIED'?researchResult(ref,'APPLIED'):o;
    }catch(error){
      // Preserve explicit integrity/conflict errors. Only unavailability or
      // current authority failure may become a conservative unknown.
      if(['OFFLINE_OBSERVATION_CHANGED','RESEARCH_ACK','RESEARCH_PACKET_DIGEST','RESEARCH_PAYLOAD_DIGEST'].includes(error.message))throw error;
      q.recordRecoveryFailure(ref,from.serviceSubject);return q.observation(id,subject)??researchResult(ref,'UNKNOWN','NATIVE_JOURNAL_UNAVAILABLE');
    }
  }
}
