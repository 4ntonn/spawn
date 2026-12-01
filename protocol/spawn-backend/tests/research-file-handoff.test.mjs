import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existingResearchFiles, ResearchFileHandoff } from '../src/core/research-file-handoff.mjs';

const H=s=>'sha256:'+createHash('sha256').update(s).digest('hex');
// Explicitly synthetic wire boundary; the production parser belongs to #82.
const canonicalJson=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonicalJson).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonicalJson(v[k])).join(',')+'}';
const wire={canonicalJson,parseEnvelope:v=>structuredClone(v)};
const scope={agenda_id:'agenda',question_id:'question',assignment_id:'research'};
const binding=(room,project,owner,external=true)=>({owner_id:owner,project_id:project,room_id:room,agent_id:'agent-'+room,installation_id:external?'install-'+room:null,installation_epoch:external?1:null,endpoint:{room_ref:'ref-'+room,project_ref:'ref-'+project},actor:{principal_ref:'ref-'+owner,installation_ref:external?'ref-install-'+room:null,agent_ref:'ref-agent-'+room}});
const A=binding('a','project-a','owner-a'), S=binding('s','project-s','owner-s'), M=binding('m','project-m','owner-m',false), B=binding('b','project-b','owner-b',false), X=binding('x','project-a','owner-a',false);
const D=H('fixture');
function harness(t){
  const dir=mkdtempSync(join(tmpdir(),'research-file-'));const dbpath=join(dir,'metadata.sqlite');let db;
  let now=1000,online=true,share=true,readAllowed=true,dependency=true,approveAgain=true,afterFetch=()=>{};let opens=0,records=0;
  const selections=new Map(),grants=new Map();
  const open=()=>{db=new DatabaseSync(dbpath);db.exec('CREATE TABLE IF NOT EXISTS assignments(id TEXT PRIMARY KEY, body TEXT);CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY, body TEXT);CREATE TABLE IF NOT EXISTS external_artifact_retention(upload_id TEXT PRIMARY KEY,submission_hash TEXT NOT NULL)');};open();
  const get=(table,id)=>JSON.parse(db.prepare('SELECT body FROM '+table+' WHERE id=?').get(id)?.body??'null');
  const set=(table,id,obj)=>db.prepare('INSERT OR REPLACE INTO '+table+' VALUES(?,?)').run(id,JSON.stringify(obj));
  const sql={exec:(q,...p)=>db.prepare(q).all(...p)},atomic=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v;}catch(e){db.exec('ROLLBACK');throw e;}};
  const service={async submissionContent(job,m,upload,request,current){opens++;assert.equal(request.method,'GET');const d=m.artifacts.find(x=>x.upload_id===upload).descriptor;
    const bytes=readFileSync(join(dir,upload));if(bytes.length!==d.size_bytes||H(bytes)!=='sha256:'+d.sha256)throw Error('ARTIFACT_HASH_MISMATCH');
    await afterFetch();await current();return new Response(bytes,{headers:{'content-length':String(bytes.length),etag:'"sha256-'+d.sha256+'"','content-type':'text/plain','cache-control':'private, no-store','content-disposition':'attachment; filename="proof.lean"','x-content-type-options':'nosniff'}});}};
  const files=existingResearchFiles(sql,{read:id=>get('assignments',id)},{read:id=>get('uploads',id)},service,wire,H);
  const ports={authorizeRecord:(subject,p)=>{records++;const s=selections.get(p.envelope_sha256);return online&&share&&s&&subject===s.author.room_id&&(approveAgain||records%2===1)?s:null;},authorizeSupport:()=>dependency,authorizeDependency:()=>dependency,authorizeCandidate:()=>share,readGrant:(ref,epoch)=>grants.get(ref+':'+epoch),authorizeRead:(subject,g)=>readAllowed&&subject===g.recipient.room_id};
  function build(){return new ResearchFileHandoff(sql,atomic,'main-research',wire,H,files,ports,()=>now)}
  let store=build();
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  function submit(author,key,text){const bytes=Buffer.from(text),job='job-'+key,upload='upload-'+key,descriptor={name:'proof.lean',media_type:'text/plain',size_bytes:bytes.length,sha256:H(bytes).slice(7)};
    const manifest={version:1,job_id:job,installation_id:author.installation_id,grant_epoch:author.installation_epoch,lease_generation:3,provenance_kind:'external_executor',artifacts:[{upload_id:upload,descriptor}]};
    const manifest_hash=H(canonicalJson(manifest)).slice(7);set('assignments',job,{kind:'owner_assignment',assignment_id:job,state:'submitted',owner_id:author.owner_id,project_id:author.project_id,room_id:author.room_id,installation_id:author.installation_id,bot_id:author.agent_id,grant_epoch:author.installation_epoch,lease_generation:3,submission:{manifest_hash,manifest}});
    set('uploads',upload,{upload_id:upload,state:'verified',job_id:job,installation_id:author.installation_id,grant_epoch:author.installation_epoch,lease_generation:3,descriptor,expires_at_ms:10});db.prepare('INSERT INTO external_artifact_retention VALUES(?,?)').run(upload,manifest_hash);writeFileSync(join(dir,upload),bytes);
    return {selection:{job_id:job,upload_id:upload},source:{kind:'file',manifest_ref:'manifest-'+key,manifest_sha256:'sha256:'+manifest_hash,artifact_ref:'artifact-'+key,sha256:'sha256:'+descriptor.sha256,size_bytes:bytes.length}};
  }
  function packet(author,material,candidateId='proof',revision=1,parent=null,dependencies=[],assignment=scope){const candidate={candidate_id:candidateId,revision,parent_sha256:parent,statement_sha256:D,producer_ref:author.actor.agent_ref,source:material.source,checker_policy_sha256:D,supporting_evidence:dependencies};const payload={kind:revision===1?'candidate':'correction',candidate};const envelope={version:'spawn.research.exchange.v1',assignment,source:author.endpoint,target:M.endpoint,actor:author.actor,payload,payload_sha256:H(canonicalJson(payload)),expires_at_ms:10000};const envelope_sha256=H(canonicalJson(envelope));selections.set(envelope_sha256,{author,selection:material.selection,source:material.source});return {envelope,envelope_sha256};}
  const grant=(d,recipient,ref='read',assignment=scope)=>{const g={ref,epoch:1,state:'active',expires_at_ms:10000,assignment,candidate_sha256:d,recipient,purpose:'review'};grants.set(ref+':1',g);return g;};
  return {get store(){return store},get opens(){return opens},submit,packet,grant,get,set,selections,grants,reopen(){db.close();open();store=build();},stopAuthor(){online=false},denyShare(){share=false},denyDependency(){dependency=false},denyRead(){readAllowed=false},failCommit(){approveAgain=false;records=0},restoreCommit(){approveAgain=true},after(fn){afterFetch=fn},advance(n){now+=n},removeRetention(id){db.prepare('DELETE FROM external_artifact_retention WHERE upload_id=?').run(id)},tamper(id,text){writeFileSync(join(dir,id),text)},count(){return db.prepare('SELECT COUNT(*) n FROM research_file_candidates_v1').get().n;}};
}
const proof='theorem harmless : True := True.intro\n';
async function text(response){return await response.text();}
test('retained original survives author disconnect and SQL reopen; independently authorized exact bytes',async t=>{
  const h=harness(t),f=h.submit(A,'one',proof),p=h.packet(A,f);const r=h.store.register(p,'a');assert.deepEqual(h.store.register(p,'a'),r);assert.equal(h.count(),1);h.grant(r.candidate_sha256,B);h.stopAuthor();h.reopen();
  assert.equal(await text(await h.store.read('read',1,'b')),proof);assert.equal(h.opens,1);assert.equal(h.count(),1);
  await assert.rejects(h.store.read('read',1,'x'),/RESEARCH_FILE_DENIED/);await assert.rejects(h.store.read('read',2,'b'),/RESEARCH_FILE_DENIED/);assert.equal(h.opens,1);
  assert.equal(h.store.readCandidate('read',r.candidate_sha256,{assignment:scope},p).author_owner_id,A.owner_id);
});
test('exact owner/installation, manifest, lease, retained marker and selected alias enforced',t=>{
  const h=harness(t),f=h.submit(A,'one',proof),p=h.packet(A,f);
  assert.throws(()=>h.store.register(p,'x'),/RESEARCH_FILE_DENIED/);
  const a=h.get('assignments',f.selection.job_id);h.set('assignments',f.selection.job_id,{...a,owner_id:X.owner_id,project_id:X.project_id,room_id:X.room_id});assert.throws(()=>h.store.register(p,'a'),/RESEARCH_FILE_SOURCE/);h.set('assignments',f.selection.job_id,a);
  const u=h.get('uploads',f.selection.upload_id);h.set('uploads',f.selection.upload_id,{...u,lease_generation:4});assert.throws(()=>h.store.register(p,'a'),/RESEARCH_FILE_UNAVAILABLE/);h.set('uploads',f.selection.upload_id,u);
  const wrong=h.packet(A,{...f,source:{...f.source,sha256:H('different')}});assert.throws(()=>h.store.register(wrong,'a'),/RESEARCH_FILE_UNAVAILABLE/);
  h.removeRetention(f.selection.upload_id);assert.throws(()=>h.store.register(p,'a'),/RESEARCH_FILE_UNAVAILABLE/);assert.equal(h.count(),0);
});
test('new candidate revision requires exact parent, author and statement; old read grant stays pinned',async t=>{
  const h=harness(t),f=h.submit(A,'one',proof),p=h.packet(A,f),r=h.store.register(p,'a');h.grant(r.candidate_sha256,B);
  const f2=h.submit(A,'two',proof+'-- revised\n');assert.throws(()=>h.store.register(h.packet(A,f2,'proof',2,D),'a'),/RESEARCH_FILE_LINEAGE/);
  const f3=h.submit(S,'three',proof);assert.throws(()=>h.store.register(h.packet(S,f3,'proof',2,r.candidate_sha256),'s'),/RESEARCH_FILE_LINEAGE/);
  const r2=h.store.register(h.packet(A,f2,'proof',2,r.candidate_sha256),'a');assert.notEqual(r2.candidate_sha256,r.candidate_sha256);assert.equal(h.count(),2);assert.equal(await text(await h.store.read('read',1,'b')),proof);
  h.grant(r2.candidate_sha256,B,'new');assert.equal(await text(await h.store.read('new',1,'b')),proof+'-- revised\n');
});
test('specialist dependencies are exact and require forwarding permission, not inherited read grants',async t=>{
  const h=harness(t),sf=h.submit(S,'s',proof),sp=h.packet(S,sf,'support'),sr=h.store.register(sp,'s');
  const f=h.submit(A,'a',proof+'-- application\n'),p=h.packet(A,f,'proof',1,null,[{candidate_sha256:sr.candidate_sha256,source:sf.source}]);
  const bad=h.packet(A,f,'bad',1,null,[{candidate_sha256:sr.candidate_sha256,source:{...sf.source,artifact_ref:'wrong'}}]);assert.throws(()=>h.store.register(bad,'a'),/RESEARCH_SUPPORT_DENIED/);
  const r=h.store.register(p,'a');h.grant(r.candidate_sha256,B);h.grant(sr.candidate_sha256,A,'support');assert.equal(await text(await h.store.read('read',1,'b')),proof+'-- application\n');await assert.rejects(h.store.read('support',1,'b'),/RESEARCH_FILE_DENIED/);
  assert.equal(h.store.candidateAuthorized('append',p.envelope.payload.candidate,{assignment:scope,sender:A},p),true);h.denyDependency();assert.equal(h.store.candidateAuthorized('append',p.envelope.payload.candidate,{assignment:scope,sender:A},p),false);assert.throws(()=>h.store.register(p,'a'),/RESEARCH_SUPPORT_DENIED/);
});
test('revocation or grant change while awaiting storage blocks delivery; no new storage read on denial',async t=>{
  const h=harness(t),f=h.submit(A,'one',proof),p=h.packet(A,f),r=h.store.register(p,'a');const g=h.grant(r.candidate_sha256,B);
  h.after(()=>h.grants.set('read:1',{...g,state:'revoked'}));await assert.rejects(h.store.read('read',1,'b'),/RESEARCH_FILE_UNAVAILABLE/);assert.equal(h.opens,1);await assert.rejects(h.store.read('read',1,'b'),/RESEARCH_FILE_DENIED/);assert.equal(h.opens,1);
});
test('tampered bytes and missing retained metadata fail closed, never substitute a later revision',async t=>{
  const h=harness(t),f=h.submit(A,'one',proof),p=h.packet(A,f),r=h.store.register(p,'a');h.grant(r.candidate_sha256,B);h.tamper(f.selection.upload_id,proof.replace('True.intro','False.elim'));await assert.rejects(h.store.read('read',1,'b'),/RESEARCH_FILE_UNAVAILABLE/);h.tamper(f.selection.upload_id,proof);h.removeRetention(f.selection.upload_id);await assert.rejects(h.store.read('read',1,'b'),/RESEARCH_FILE_DENIED/);
});
test('record admission failure rolls back metadata; expired or unrelated scope cannot read',async t=>{
  const h=harness(t),f=h.submit(A,'one',proof),p=h.packet(A,f);h.failCommit();assert.throws(()=>h.store.register(p,'a'));assert.equal(h.count(),0);h.restoreCommit();
  const r=h.store.register(p,'a');assert.equal(h.count(),1);h.grant(r.candidate_sha256,B,'foreign',{...scope,assignment_id:'other'});await assert.rejects(h.store.read('foreign',1,'b'),/RESEARCH_FILE_DENIED/);h.grant(r.candidate_sha256,B);h.advance(9001);await assert.rejects(h.store.read('read',1,'b'),/RESEARCH_FILE_DENIED/);assert.equal(h.opens,0);
});

test('in-place change to a still-active grant cannot silently change the read phase',async t=>{
  const h=harness(t),f=h.submit(A,'one',proof),p=h.packet(A,f),r=h.store.register(p,'a');const g=h.grant(r.candidate_sha256,B);
  h.after(()=>{g.purpose='specialist';});await assert.rejects(h.store.read('read',1,'b'),/RESEARCH_FILE_UNAVAILABLE/);assert.equal(h.opens,1);
});
