import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { OfflineWorkspace, OfflineWorker, SqliteWorkbenchStore } from '../spawn-backend/src/core/offline-workbench.mjs';
import { CONVERSATION_VERSION, hash, endpointKey } from '../spawn-backend/src/core/offline-conversation.mjs';
import * as wire from '../spawn-backend/src/core/research-exchange.mjs';

// Demo-only identity issuer. Use a new scratch directory; no application
// credentials, network authority, actual signed grants or billing are loaded.
export const A={project_ref:'project-a',room_ref:'room-a'},B={project_ref:'project-b',room_ref:'room-b'},C={project_ref:'project-c',room_ref:'room-c'};
const same=(a,b)=>endpointKey(a)===endpointKey(b);
// Explicit local fixture identities, no bearer token or real host permission.
// Each subject is an opaque object; identity is resolved by the host closure.
export function openFixtureWorkbench(dir,options={}){
  const subjects=new Map(),identities=new Map();
  const scopes=[A,B,C],open=new Map();let control,worker;const limit=options.capacity??8;
  for(const [i,scope] of scopes.entries()){
    const who={owner:'owner-'+i,scope,actor:'actor-'+i,user:Object.freeze({}),service:Object.freeze({}),seal:Object.freeze({})};
    for(const kind of ['user','service','seal'])subjects.set(who[kind],{...who,kind});identities.set(endpointKey(scope),who);
  }
  const who=scope=>identities.get(endpointKey(scope));
  const ws=s=>open.get(endpointKey(s));
  // The fixture clock is durable and only moves forward. The owner consent
  // flags are stored in each independent workspace, not in process memory.
  const now=()=>{const value=Number(control.getMeta('fixture-time'));if(!Number.isSafeInteger(value)||value<1000)throw Error('FIXTURE_CLOCK');return value;};
  function flags(name,resolve){
    const store=key=>{const identity=resolve(key),w=identity&&ws(identity.scope);if(!w)throw Error('FIXTURE_SCOPE');return w.store;};
    const meta='fixture-flag:'+name;
    const set=(key,value)=>{const s=store(key);s.atomic(()=>s.setMeta(meta,value?'1':'0'));};
    return {has:key=>{const value=store(key).getMeta(meta);if(value!=='0'&&value!=='1')throw Error('FIXTURE_AUTHORITY_STATE_UNAVAILABLE');return value==='1';},add:key=>set(key,true),delete:key=>set(key,false),clear:()=>{for(const identity of identities.values()){const s=ws(identity.scope).store;s.atomic(()=>s.setMeta(meta,'0'));}}};
  }
  const revoked=flags('revoked',key=>identities.get(key)),withdrawn=flags('withdrawn',key=>identities.get(key)),unavailable=flags('unavailable',owner=>[...identities.values()].find(x=>x.owner===owner));
  const authentic=(s,scope,kind)=>{const x=subjects.get(s);return !!x&&x.kind===kind&&same(x.scope,scope)&&!unavailable.has(x.owner);};
  const grant=(source,target)=>hash(['fixture-grant',source,target]);
  const allowed=r=>r.grant.ref===grant(r.source,r.target)&&r.grant.epoch===1&&!revoked.has(endpointKey(r.source))&&r.expires_at_ms>now();
  const recipientAllowed=r=>allowed(r)&&!withdrawn.has(endpointKey(r.target));
  // Every direction is an explicitly enrolled synthetic fixture pair. The
  // local store is independent; actual deployment must provide its own grants.
  const authority=local=>({conversation(action,s,r){
    if(!who(r.source)||!who(r.target)||r.actor!==who(r.source).actor)return false;
    if(action==='enqueue'||action==='cancel'||action==='request_seal')return same(local,r.source)&&authentic(s,r.source,'user')&&(action==='enqueue'?allowed(r):true);
    if(action==='replay'||action==='status')return same(local,r.source)&&authentic(s,r.source,'user');
    if(action==='dispatch')return same(local,r.source)&&authentic(s,r.source,'service')&&allowed(r);
    if(action==='recover')return same(local,r.source)&&(authentic(s,r.source,'service')||authentic(s,r.source,'user'));
    if(action==='settle')return same(local,r.source)&&authentic(s,r.target,'service');
    if(action==='receive')return same(local,r.target)&&authentic(s,r.source,'service')&&recipientAllowed(r);
    if(action==='receive_replay')return same(local,r.target)&&authentic(s,r.source,'service');
    if(action==='observe')return same(local,r.target)&&(authentic(s,r.source,'service')||authentic(s,r.target,'seal'));
    if(action==='seal')return same(local,r.target)&&authentic(s,r.target,'seal');
    if(action==='read')return same(local,r.target)&&authentic(s,r.target,'user')&&recipientAllowed(r);
    return false;
  },research(action,s,p){const e=p.envelope;if(!who(e.source)||!who(e.target)||e.actor.principal_ref!==who(e.source).actor)return false;
    if(['append','retry','specialist','append_replay','status'].includes(action))return same(local,p.coordinator)&&authentic(s,e.source,'user')&&(['append_replay','status'].includes(action)||allowed(e));
    if(action==='dispatch')return same(local,p.coordinator)&&authentic(s,p.coordinator,'service')&&allowed(e);
    if(action==='receive'||action==='receive_replay')return same(local,e.target)&&authentic(s,p.coordinator,'service')&&(action==='receive_replay'||recipientAllowed(e));
    if(action==='ack')return same(local,p.coordinator)&&authentic(s,e.target,'service');
    if(action==='read')return same(local,e.target)&&authentic(s,e.target,'user')&&recipientAllowed(e);
    return false;
  },researchObservation(action,s,r){return authentic(s,r.coordinator,'service')&&same(local,action==='request'?r.coordinator:r.target)&&!!who(r.target);}});
  const close=()=>{for(const w of open.values())w.close();open.clear();if(control){control.close();control=undefined;}};
  function reopen(){close();
    // An older fixture or a lost control database cannot establish its clock
    // and current consent by default. Preserve its files for inspection.
    const hadWorkspace=scopes.some((_,i)=>existsSync(join(dir,'workspace-'+i+'.sqlite')));
    try{
      control=new SqliteWorkbenchStore(join(dir,'worker.sqlite'),{project_ref:'local-control',room_ref:'worker'},now);
      control.atomic(()=>{if(control.getMeta('fixture-time')===null){if(hadWorkspace||control.getMeta('pin:worker-lanes')!==null)throw Error('FIXTURE_AUTHORITY_STATE_UNAVAILABLE');control.setMeta('fixture-time','1000');}});
      now();
      for(const [i,s] of scopes.entries()){
        const w=new OfflineWorkspace(join(dir,'workspace-'+i+'.sqlite'),s,authority(s),{now,conversation:{capacity:limit,leaseMs:100,maxAttempts:2}});
        open.set(endpointKey(s),w);
        w.store.atomic(()=>{
          const fresh=w.store.getMeta('pin:fixture-authority')===null;
          if(fresh){
            const retained=['offline_conversation_outbox_v1','offline_conversation_inbox_v1','research_outbox_v1','research_inbox_v1'].some(table=>w.store.db.prepare('SELECT 1 FROM '+table+' LIMIT 1').get());
            if(retained)throw Error('FIXTURE_AUTHORITY_STATE_UNAVAILABLE');
          }
          for(const flag of ['revoked','withdrawn','unavailable']){
            const key='fixture-flag:'+flag,value=w.store.getMeta(key);
            if(fresh&&value===null)w.store.setMeta(key,'0');
            else if(value!=='0'&&value!=='1')throw Error('FIXTURE_AUTHORITY_STATE_UNAVAILABLE');
          }
          w.store.pinPolicy('fixture-authority',{version:1,owner:who(s).owner,actor:who(s).actor,scope:s});
        });
      }
      worker=new OfflineWorker(control,scopes.map(scope=>({workspace:ws(scope),serviceSubject:who(scope).service})),{maxVisits:24});
    }catch(error){close();throw error;}}
  reopen();
  const msg=(source,target,key,thread='chat',reply_to=null,text='Hello '+key)=>({version:CONVERSATION_VERSION,source,target,actor:who(source).actor,thread,original_key:key,grant:{ref:grant(source,target),epoch:1},expires_at_ms:now()+99000,text,reply_to});
  const research=(source,target,thread)=>{const payload={kind:'request',purpose:'research',question_sha256:hash('question'),input:null,capability:null,budget:{mode:'external_self',payer_ref:who(source).actor,cap_micro_usd:null,authorization_ref:null},parent_thread:null};return {version:wire.VERSION,assignment:{agenda_id:'agenda',question_id:'q',assignment_id:thread},source,target,actor:{principal_ref:who(source).actor,installation_ref:null,agent_ref:null},message_id:thread+'-1',thread_id:thread,reply_to:null,sequence:1,original_key:thread+'-1',grant:{ref:grant(source,target),epoch:1},disclosure:{decision_ref:'fixture-decision',policy_sha256:hash('policy'),purpose:'research',recipient:target},expires_at_ms:1000000,payload,payload_sha256:hash(payload)};};
  return {ws,who,msg,research,reopen,close,revoked,withdrawn,unavailable,advance:n=>control.atomic(()=>{const next=now()+n;if(!Number.isSafeInteger(n)||n<0||!Number.isSafeInteger(next)||next>Number.MAX_SAFE_INTEGER-86400000)throw Error('FIXTURE_CLOCK');control.setMeta('fixture-time',String(next));}),now,get worker(){return worker;}};
}
