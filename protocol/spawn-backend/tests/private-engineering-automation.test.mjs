import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as automation from '../src/core/private-engineering-automation.mjs';
const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
const H=v=>'sha256:'+createHash('sha256').update(typeof v==='string'?v:canonical(v)).digest('hex');
const eng={owner_id:'eng',project_id:'p',room_id:'coding',room_revision:1};
const dot={owner_id:'dot',project_id:'p2',room_id:'dot',installation_id:'dot-install',bot_id:'dot-bot',client_id:'chatgpt',grant_epoch:4,room_policy_revision:2};
const executor={owner_id:'eng',project_id:'p',room_id:'coding',installation_id:'codex-install',bot_id:'codex-bot',client_id:'codex',grant_epoch:1,room_policy_revision:0};
const reviewer={...dot,room_id:'review',room_revision:5,installation_id:'hermes-install',bot_id:'hermes-bot',client_id:'hermes',grant_epoch:1,room_policy_revision:0};
const policy={version:'spawn.private-engineering-review-automation.v1',reviewer,candidate_name:'benchmark-evidence.txt',candidate_schema:automation.ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA,verdict_name:'verdict.txt',delivery_ms:60000,release_verdict:true};
const base={engineering:eng,coordinator:dot,executor,repository:'example/spawn',commit:'a'.repeat(40),review_verification:{entry_point:'tests/benchmark.mjs',node_version:'v26.7.0'},expires_at_ms:200000};
const source={assignment_id:'owner_assignment_'+'b'.repeat(64),assignment_hash:'c'.repeat(64)};
const evidence={schema:policy.candidate_schema,repository:base.repository,base_commit:base.commit,candidate_commit:'d'.repeat(40),candidate_tree:'e'.repeat(40),assignment_id:source.assignment_id,assignment_sha256:'sha256:'+source.assignment_hash,entry_point:base.review_verification.entry_point,node_version:base.review_verification.node_version};
function assignment(original,seat,filename,text){const artifacts=[{upload_id:'upload-'+seat.bot_id,descriptor:{name:filename,media_type:'text/plain',size_bytes:Buffer.byteLength(text),sha256:H(text).slice(7)}}];const manifest={version:1,provenance_kind:'external_executor',job_id:original.assignment_id,installation_id:seat.installation_id,grant_epoch:seat.grant_epoch,lease_generation:1,artifacts};return {...original,...seat,lease_generation:1,state:'submitted',submission:{manifest_hash:H(manifest).slice(7),manifest}};}
function fixture(p=policy){const terms={...base,...(p?{review_automation:p}:{})};const root={id:H(terms),state:'dispatched',terms,original:source};const a=assignment(source,executor,policy.candidate_name,JSON.stringify(evidence));return {root,source:a,selection:null,reviewAssignment:null,now:1000,canonicalJson:canonical,hash:H};}
const plan=automation.planAutomaticReview;
const verify=automation.verifyAutomaticCandidate;
const valid=automation.isReviewAutomation;
function selected(f,state='offered'){const terms=plan(f).command.terms;const id=H(terms);const review={assignment_id:'owner_assignment_'+'f'.repeat(64),assignment_hash:'1'.repeat(64)};return {id,terms,state,review:state==='offered'?null:review,result:null};}
function repin(a){a.submission.manifest_hash=H(a.submission.manifest).slice(7);}
test('manual grants cannot acquire automatic effects',()=>{assert.equal(plan(fixture(null)).state,'manual');});
test('policy fixes an independent reviewer and rejects extra authority',()=>{assert.equal(valid(policy,base),true);for(const p of [{...policy,reviewer:{...reviewer,owner_id:'eng'}},{...policy,reviewer:{...reviewer,bot_id:dot.bot_id}},{...policy,candidate_name:'../file'},{...policy,delivery_ms:0},{...policy,extra:true}])assert.equal(valid(p,base),false);});
test('selects exactly one declared file and stable immutable review terms across retry',()=>{const f=fixture();const p=plan(f);assert.equal(p.command.action,'offer_review');assert.deepEqual(p,plan({...f,now:2000}));assert.equal(p.command.terms.candidate.sha256,H(JSON.stringify(evidence)));assert.equal(p.command.terms.expires_at_ms,base.expires_at_ms);assert.equal(p.command.terms.reviewer.installation_id,reviewer.installation_id);});
test('ambiguous, missing, tampered and oversized artifacts are held',()=>{for(const change of [a=>a.push({...a[0],upload_id:'duplicate'}),a=>a[0].descriptor.name='other.txt',a=>a[0].descriptor.size_bytes=8193,a=>a[0].descriptor.media_type='application/json']){const f=fixture();change(f.source.submission.manifest.artifacts);repin(f.source);assert.throws(()=>plan(f),/AUTOMATION_FILE/);}const f=fixture();f.source.submission.manifest.artifacts[0].descriptor.sha256='9'.repeat(64);assert.throws(()=>plan(f),/AUTOMATION_FILE/);});
test('existing review must match the same root, candidate, reviewer and delivery policy',()=>{const f=fixture();f.selection=selected(f);assert.deepEqual(plan(f).command,{action:'accept_review',review_id:f.selection.id});f.selection.terms.delivery_ms=120000;f.selection.id=H(f.selection.terms);assert.throws(()=>plan(f),/AUTOMATION_CONFLICT/);});
test('only the named verdict can be released and only when authorized',()=>{for(const enabled of [true,false]){const f=fixture({...policy,release_verdict:enabled});f.selection=selected(f,'reviewing');f.reviewAssignment=assignment(f.selection.review,reviewer,policy.verdict_name,JSON.stringify({review_id:f.selection.id,candidate_sha256:f.selection.terms.candidate.sha256,verdict:'pass',findings:'ok'}));const p=plan(f);assert.equal(p.state,enabled?'action':'manual');if(enabled){assert.equal(p.command.action,'release_review');assert.equal(p.command.review_id,f.selection.id);}}});
test('wait, stop and expire without creating a review',()=>{const f=fixture();f.source.state='running';assert.equal(plan(f).state,'waiting');f.source.state='abandoned';assert.equal(plan(f).state,'stopped');f.source.state='submitted';f.now=base.expires_at_ms;assert.equal(plan(f).state,'stopped');f.now=1000;f.root.state='revoked';assert.equal(plan(f).state,'stopped');});
test('candidate content must bind the approved repository, source, benchmark and original assignment',()=>{const f=fixture();assert.doesNotThrow(()=>verify(JSON.stringify(evidence),f.root.terms,source));for(const patch of [{repository:'other/repo'},{base_commit:'9'.repeat(40)},{candidate_tree:'invalid'},{assignment_id:'foreign'},{assignment_sha256:H('other')},{entry_point:'tests/other.mjs'},{node_version:'v1.0.0'},{schema:'different'}])assert.throws(()=>verify(JSON.stringify({...evidence,...patch}),f.root.terms,source),/AUTOMATION_EVIDENCE/);});
test('automatic review exposes only the supported evidence pointer',()=>{
  const terms=fixture().root.terms;
  const unsupported={...policy,candidate_schema:'spawn.transport-retention-benchmark.evidence.v1'};
  assert.equal(valid(unsupported,base),false);
  assert.throws(()=>verify(JSON.stringify({...evidence,note:'Sample annotation'}),terms,source),/AUTOMATION_EVIDENCE/);
  assert.throws(()=>verify(JSON.stringify(evidence,null,2),terms,source),/AUTOMATION_EVIDENCE/);
});
