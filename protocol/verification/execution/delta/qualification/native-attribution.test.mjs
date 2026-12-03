import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OfflineWorkspace } from '../../../../spawn-backend/src/core/offline-workbench.mjs';
import { ResearchStageEvidence } from '../../stage-evidence.mjs';
import { DELTA_RISC_ZERO_PROFILE, DELTA_OPENVM_PROFILE } from '../../verify.mjs';
import { NativeDeltaW6Attribution } from '../native-attribution.mjs';
import { nativeFixture, sourcePath, sha, digest } from './native-fixture.mjs';
import { STAGE } from '../verify.mjs';

const nativeRoot = process.env.SPAWN_DELTA_NATIVE_CHECKOUT;
assert.ok(nativeRoot, 'set SPAWN_DELTA_NATIVE_CHECKOUT to the pinned #473 checkout');
const expected = 'a142302bc26f497918ec53e8674385cf35ff4e1c';
assert.equal(execFileSync('git',['-C',nativeRoot,'rev-parse','HEAD'],{encoding:'utf8'}).trim(), expected);
assert.equal(execFileSync('git',['-C',nativeRoot,'-c','core.fsmonitor=false','status','--porcelain=v1','--untracked-files=all'],{encoding:'utf8'}).trim(),'',
  'native qualification requires a clean pinned checkout');
const upstream = file => import(pathToFileURL(join(nativeRoot,file)));
const {createDeltaMissionDriver} = await upstream('protocol/spawn-backend/src/slop-cash/research-mission-v2.mjs');
const {materializeCandidateCheckout,recoverCandidateCheckout} = await upstream('services/slop-cash-runner/src/candidate-checkout-v2.mjs');
const local = name => readFileSync(new URL('../fixtures/'+name,import.meta.url));
const engine = process.env.SPAWN_ATTRIBUTION_ENGINE || 'risc0';
assert.ok(['risc0','openvm'].includes(engine));
const verifier = engine === 'risc0' ? process.env.SPAWN_RECEIPT_VERIFIER : process.env.SPAWN_OPENVM_VERIFIER;
assert.ok(verifier, 'set the selected engine verifier path');
const profile = engine === 'risc0' ? DELTA_RISC_ZERO_PROFILE : DELTA_OPENVM_PROFILE;
const fixtureName = process.env.SPAWN_ATTRIBUTION_CASE || 'pass';
assert.ok(['pass','reject'].includes(fixtureName));
const input = local(fixtureName+'.bin'), delivery = JSON.parse(local(fixtureName+'.json'));
const proofFor = name => engine === 'risc0' ? local(name+'.receipt') : readFileSync(new URL('../openvm/fixtures/'+name+'.app.proof',import.meta.url));
const subject = Object.freeze({});
function removeFixture(dir) {
  function makeWritable(directory) {
    chmodSync(directory,0o700);
    for (const entry of readdirSync(directory,{withFileTypes:true})) {
      if (entry.isDirectory()) makeWritable(join(directory,entry.name));
    }
  }
  makeWritable(dir);
  rmSync(dir,{recursive:true,force:true});
}
const roleNames = ['derivation','counterexample','synthesis','formalization','independent_review'];

function transport(dir, state) {
  const auth = {research:(_scope,who)=>who===subject,conversation:()=>false,researchObservation:()=>false};
  const workspace = (name,scope) => new OfflineWorkspace(join(dir,name),scope,auth,{now:()=>1000});
  const receiver = workspace('receiver.sqlite',delivery.target), sender = workspace('sender.sqlite',delivery.source);
  const stageEvidence = new ResearchStageEvidence(receiver,(action,who,ctx)=>{
    if (who !== subject || ctx.stage !== STAGE) return null;
    if (action === 'read') return true;
    if (!state.stageFence) return null;
    const name = ctx.delivery.payload.kind === 'correction' ? 'reject' : 'pass';
    return {stage:STAGE,profile,verifier,fence:state.stageFence,input:local(name+'.bin'),artifact:local(name+'.le32')};
  });
  async function seed() {
    const pass = JSON.parse(local('pass.json'));
    const wire = (e,target,ack=true) => {
      receiver.research.transport.append(e,subject);
      const lease = receiver.research.claim(subject);
      const signed = target.research.transport.receive(lease.packet,subject);
      if (ack) receiver.research.transport.acknowledge(signed,subject);
      return {lease,signed};
    };
    const message = (sequence,id,reply,source,target,payload) => ({...pass,source,target,sequence,message_id:id,original_key:id,
      reply_to:reply,payload,payload_sha256:digest(payload),disclosure:{...pass.disclosure,purpose:sequence===1?'research':'verification',recipient:target}});
    wire(message(1,'start-1',null,pass.target,pass.source,{kind:'request',purpose:'research',question_sha256:sha('q'),
      input:null,capability:null,parent_thread:null,budget:{mode:'external_self',payer_ref:'fixture',cap_micro_usd:null,authorization_ref:null}}),sender);
    wire(message(2,'accept-1','start-1',pass.source,pass.target,{kind:'accept',reason:'accepted'}),receiver);
    let last = wire(pass,receiver,false);
    let record = await stageEvidence.attach(subject,last.lease,STAGE,proofFor('pass'));
    if (fixtureName === 'reject') {
      receiver.research.transport.acknowledge(last.signed,subject);
      last = wire(delivery,receiver,false);
      record = await stageEvidence.attach(subject,last.lease,STAGE,proofFor('reject'));
    }
    return record;
  }
  return {stageEvidence,seed,close:()=>{receiver.close();sender.close();}};
}

function nativeMission(s, candidate) {
  const actor = role => ({owner_id:'owner',project_id:'project',room_id:'room',installation_id:'install-'+role,bot_id:'bot-'+role,
    controlling_principal:'owner-'+role,room_revision:1,grant_epoch:1,delivery_ms:60000,
    grant_sha256:sha('grant-'+role),capability_sha256:sha('cap-'+role)});
  const plan = { version:'spawn.slop-cash.mission-v2',owner_id:'owner',project_id:'project',room_id:'room',room_revision:1,
    mission_id:'w6-fixture',mission_revision:1,work_id:'work',work_revision:1,work_sha256:sha('work'),
    mission_sha256:s.mission_sha256,baseline_mission_sha256:s.mission_sha256,baseline_sha256:sha('baseline'),
    target_sha256:s.target_sha256,source_binding_sha256:s.source_binding_sha256,mandate_sha256:sha('mandate'),
    knowledge_release_sha256:sha('native release'),baseline_complete:true,cancelled:false,
    actors:Object.fromEntries(roleNames.map(role=>[role,actor(role)])),checker:{repository:s.repository,repository_id:s.repository_id,
      base:s.base.commit,claim_strength:s.claim_strength,policy_sha256:s.checker_policy_sha256,statement_sha256:s.statement_sha256,
      imports_sha256:s.imports_sha256,axiom_policy_sha256:s.axiom_policy_sha256,toolchain_sha256:sha('toolchain'),image_sha256:sha('image'),
      dependency_policy_sha256:sha('dependencies'),validate_resource_policy_sha256:sha('resources'),validate_axioms_resource_policy_sha256:sha('audit resources')}};
  const originals = new Map(), requests = [];
  const state = { authorized:true, beforeRead:null };
  const port = { hash:digest, readPlan:async()=>structuredClone(plan),
    assertCurrent:async who=>{assert.ok(who===subject && state.authorized,'native read denied');},
    readOriginal:async(_,r)=>{state.beforeRead?.();return structuredClone(originals.get(r.original_key)??{state:'absent'});},
    resolveRoleBrief:async()=>sha('brief'),retainIntent:async(_,r)=>digest(r),
    ensureOriginal:async(_,r)=>{
      assert.ok(roleNames.includes(r.stage),'unexpected validator dispatch');
      const selection={release_sha256:sha('release '+r.stage),artifact_sha256:sha('artifact '+r.stage),native_receipt_sha256:sha('receipt '+r.stage),
        outcome:'result',controlling_principal:r.actor.controlling_principal,installation_id:r.actor.installation_id,grant_epoch:r.actor.grant_epoch};
      if(r.stage==='formalization') selection.candidate=structuredClone(candidate);
      const item={state:'selected',original_key:r.original_key,request_sha256:digest(r),native_id:'fixture-'+r.stage,selection};
      requests.push(structuredClone(r));originals.set(r.original_key,item);return structuredClone(item);
    }, resolveValidationBinding:async()=>null };
  const driver=createDeltaMissionDriver({port,roleProfiles:()=>roleNames.map(role=>({role}))});
  return {port,plan,state,requests,originals,advance:()=>driver.advance(subject,plan.mission_id)};
}

function bind(stageEvidence, missionPort, custody, link, state) {
  return new NativeDeltaW6Attribution({ stageEvidence,missionPort,recoverCandidateCheckout,
    resolveCheckout:async()=>custody,resolveLink:(_action,who)=>who===subject&&state.linkFence&&state.checkoutFence&&state.nativeFence?
    {...link,fence:state.linkFence,checkout_fence:state.checkoutFence,native_fence:state.nativeFence}:null });
}

if (process.argv[2] === '--restart') {
  const dir = process.argv[3];
  const { state, plan, original, request, link, selection, receipt, checkoutRoot, blob } = JSON.parse(readFileSync(join(dir,'native-original.json'),'utf8'));
  const port = { hash:digest, readPlan:async()=>plan,readOriginal:async()=>original,
    assertCurrent:async(who,req,action)=>assert.ok(who===subject && req.original_key===original.original_key && action==='read') };
  const h=transport(dir,state);
  try {
    const custody = {selection,expectedReceipt:receipt,checkoutRoot,fileBytes:Buffer.from(blob,'base64'),
      authorize:async()=>!!state.checkoutFence,signal:AbortSignal.timeout(300000)};
    const record = await bind(h.stageEvidence,port,custody,link,state).reverify(subject,request);
    process.stdout.write(JSON.stringify(record));
  } finally {h.close();}
} else test('selected native Git original, recovered checkout and actual stage proof agree through restart and changed authority',async t=>{
  const dir=mkdtempSync(join(homedir(),'.delta-w6-attribution-'));
  t.after(()=>removeFixture(dir));
  const git=nativeFixture(dir,input);
  const state={stageFence:'stage-1', checkoutFence:'source-1', linkFence:'link-1', nativeFence:'native-1'};
  const grant=async()=>!!state.checkoutFence;
  const materialized=await materializeCandidateCheckout({...git,authorize:grant,signal:AbortSignal.timeout(300000)});
  const mission=nativeMission(git.selection,materialized.candidate);
  const progress=await mission.advance();
  assert.equal(progress.reason,'validator_binding_unavailable'); assert.equal(mission.requests.length,4);
  const request=mission.requests.find(item=>item.stage==='formalization'), original=mission.originals.get(request.original_key);
  let h=transport(dir,state);
  t.after(()=>h.close());
  const evidence=await h.seed();
  const link={native_original_key:request.original_key,native_request_sha256:original.request_sha256,
    native_selection_sha256:digest(original.selection),native_release_sha256:original.selection.release_sha256,
    source_receipt_sha256:materialized.candidate.source_receipt_sha256,delivery_id:evidence.delivery_id,
    stage_record_sha256:digest(evidence),path:sourcePath};
  const custody={selection:git.selection,expectedReceipt:materialized.receipt,checkoutRoot:materialized.directory,
    fileBytes:git.fileBytes,authorize:grant,signal:AbortSignal.timeout(300000)};
  const journalForCurrentHandle=()=>bind(h.stageEvidence,mission.port,custody,link,state);
  // Verified Git checkout can be recovered after the original raw Git input is removed.
  rmSync(git.inputDirectory,{recursive:true,force:true});
  let journal=journalForCurrentHandle();
  await assert.rejects(journal.reverify(subject,request),/no retained attribution/);
  const record=await journal.attach(subject,request);
  assert.equal(record.source_blob_sha256,sha(git.fileBytes)); assert.equal(record.certificate_sha256,sha(input));
  assert.equal(record.check_outcome,fixtureName==='pass'?'pass':'reject');
  assert.deepEqual(record.git_candidate,materialized.candidate);
  assert.equal(record.native_candidate_sha256,mission.port.hash(materialized.candidate));
  assert.equal(record.stage_candidate_sha256,evidence.candidate_sha256);
  assert.deepEqual(await journal.attach(subject,request),record);
  writeFileSync(join(dir,'native-original.json'),JSON.stringify({state,plan:mission.plan,original,request,link,selection:git.selection,
    receipt:materialized.receipt,checkoutRoot:materialized.directory,blob:git.fileBytes.toString('base64')}),{mode:0o600});
  h.close();
  const recovered=execFileSync(process.execPath,['--disable-warning=ExperimentalWarning',fileURLToPath(import.meta.url),'--restart',dir],
    {encoding:'utf8',timeout:60000});
  assert.deepEqual(JSON.parse(recovered),record);
  h=transport(dir,state);journal=journalForCurrentHandle();
  assert.deepEqual(await journal.reverify(subject,request),record);
  assert.equal(mission.requests.length,4); assert.deepEqual(mission.originals.get(request.original_key),original);
  const tryChange=async(target,key,value,reason)=>{
    const previous=target[key];target[key]=value;
    try{await assert.rejects(journal.attach(subject,request),reason);}finally{target[key]=previous;}
  };
  await tryChange(mission.plan,'cancelled',true,/mission unavailable/);
  await tryChange(original.selection,'release_sha256',sha('another release'),/link authority/);
  await tryChange(link,'native_request_sha256',sha('another request'),/link authority/);
  await tryChange(link,'source_receipt_sha256',sha('another checkout'),/link authority/);
  await tryChange(link,'stage_record_sha256',sha('another proof'),/W6 evidence/);
  await tryChange(custody,'fileBytes',Buffer.from('a different theorem'),/source bytes/);
  await tryChange(state,'checkoutFence',null,/link authority/);
  for(const field of ['stageFence','checkoutFence','nativeFence']){
    const old=state[field];let reads=0;
    mission.state.beforeRead=()=>{if(++reads===2)state[field]=null;};
    try{await assert.rejects(journal.attach(subject,request),/authority/);}
    finally{state[field]=old;mission.state.beforeRead=null;}
  }
  assert.deepEqual(await journal.reverify(subject,request),record);
  assert.equal(h.stageEvidence.store.sql.exec('SELECT COUNT(*) AS n FROM research_delta_w6_attribution_v1')[0].n,1);
  // A second valid Git blob, with a genuinely different certificate, must not inherit this proof.
  const other=mkdtempSync(join(homedir(),'.delta-w6-other-'));t.after(()=>removeFixture(other));
  const alternate=nativeFixture(other,local(fixtureName==='pass'?'reject.bin':'pass.bin'));
  const altCheckout=await materializeCandidateCheckout({...alternate,authorize:grant,signal:AbortSignal.timeout(300000)});
  const alt=nativeMission(alternate.selection,altCheckout.candidate);
  await alt.advance();const altReq=alt.requests.find(r=>r.stage==='formalization');
  const altOrig=alt.originals.get(altReq.original_key);
  const alternateJournal=new NativeDeltaW6Attribution({stageEvidence:h.stageEvidence,missionPort:alt.port,recoverCandidateCheckout,
    resolveCheckout:async()=>({...custody,selection:alternate.selection,fileBytes:alternate.fileBytes,expectedReceipt:altCheckout.receipt,checkoutRoot:altCheckout.directory}),
    resolveLink:()=>({...link,native_original_key:altReq.original_key,native_request_sha256:altOrig.request_sha256,native_selection_sha256:digest(altOrig.selection),
      source_receipt_sha256:altCheckout.candidate.source_receipt_sha256,fence:'link-1',checkout_fence:'source-1',native_fence:'native-1'})});
  await assert.rejects(alternateJournal.attach(subject,altReq),/W6 evidence does not match/);
});
