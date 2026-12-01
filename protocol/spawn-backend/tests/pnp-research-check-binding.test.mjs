import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pnpCheckBindingError,pnpResearchCheckerPolicy,projectPnpResearchVerification} from '../src/pnp/research-check-binding.mjs';
const canonical=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(canonical).join(',')+']':'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';
const H=x=>'sha256:'+createHash('sha256').update(typeof x==='string'?x:canonical(x)).digest('hex');
const D=x=>H(x).slice(7);
function fixture(){
  const pins={base_sha:'1'.repeat(40),checker_sha256:D('checker'),verifier_sha256:D('verifier'),guard_sha256:D('guard'),toolchain_sha256:D('toolchain'),lakefile_sha256:D('lakefile'),lake_manifest_sha256:D('lake'),mathlib_sha:'2'.repeat(40),image_sha256:D('image'),command_profile:'pequalnp-official-check-v1'};
  const statement='∀ p : Prop, p → p',source='theorem harmless : ∀ p : Prop, p → p := fun _ h => h\n';
  const manifest={...pins,schema:'spawn.pnp.proof-manifest.v1',scope:D('scope'),attempt_id:'lease-1',gap_id:'gap-1',file:'lean/PEqualNP/Outside/L_harmless.lean',module:'PEqualNP.Outside.L_harmless',statement,statement_sha256:D(statement),imports:[]};
  const candidate={source,sha256:D(source),attempt:1};
  const manifest_sha256=D(manifest),intent=D({schema:'spawn.pnp.worker-intent.v1',manifest_sha256,candidate_sha256:candidate.sha256});
  const identity={check_id:intent,operation_id:'pnp-check:'+intent,intent_sha256:intent,manifest_sha256,scope:manifest.scope,attempt_id:manifest.attempt_id,candidate_sha256:candidate.sha256};
  const receipt={...pins,...identity,schema:'spawn.pnp.worker-receipt.v1',statement_sha256:manifest.statement_sha256,execution:'isolated-official',verdict:'accepted'};
  const check={...identity,schema:'spawn.pnp.worker-snapshot.v1',state:'completed',receipt:{...receipt,receipt_sha256:D(receipt)}};
  const c={candidate_id:'c',revision:1,parent_sha256:null,statement_sha256:H(statement),producer_ref:'agent',source:{kind:'file',manifest_ref:'manifest',manifest_sha256:H('files'),artifact_ref:'artifact',sha256:H(source),size_bytes:Buffer.byteLength(source)},checker_policy_sha256:pnpResearchCheckerPolicy(manifest,H),supporting_evidence:[]};
  const selection={candidate:c,candidate_sha256:H(c),desk_scope:manifest.scope,desk_attempt_id:manifest.attempt_id,manifest_sha256:'sha256:'+manifest_sha256,check_id:intent,receipt_sha256:'sha256:'+check.receipt.receipt_sha256};
  const official=(_receipt,original)=>original.file===manifest.file&&original.module===manifest.module&&original.candidate_sha256===candidate.sha256;
  return {manifest,candidate,check,selection,official};
}
const binding=f=>pnpCheckBindingError(f.manifest,f.candidate,f.check,H);
const project=f=>projectPnpResearchVerification(f.selection,f.manifest,f.candidate,f.check,H,f.official);
test('exact retained checker original and authorized file candidate project the same receipt',()=>{
  const f=fixture();assert.equal(binding(f),null);assert.deepEqual(project(f),{kind:'verification',candidate_sha256:f.selection.candidate_sha256,checker_policy_sha256:f.selection.candidate.checker_policy_sha256,receipt_sha256:f.selection.receipt_sha256,evidence_class:'local_checker',verdict:'pass'});
});
test('tampered source or statement is rejected even when stored digest and receipt agree',()=>{
  const f=fixture();f.candidate.source+='changed';assert.equal(binding(f),'PNP_CHECK_INPUT_MISMATCH');assert.equal(project(f),null);
  const g=fixture();g.manifest.statement+='changed';assert.equal(binding(g),'PNP_CHECK_INPUT_MISMATCH');
});
test('nonterminal snapshots cannot carry a terminal receipt or export a pass',()=>{
  const f=fixture();f.check.state='running';assert.equal(binding(f),'PNP_CHECK_BINDING_MISMATCH');assert.equal(project(f),null);f.check.receipt=null;assert.equal(binding(f),null);assert.equal(project(f),null);
});
test('receipt integrity, original attempt, pins and candidate revision are exact',()=>{
  for(const change of [f=>{f.check.receipt.attempt_id='other'},f=>{f.check.receipt.image_sha256=D('other')},f=>{f.check.receipt.statement_sha256=D('other')}]){
    const f=fixture();change(f);const {receipt_sha256,...unsigned}=f.check.receipt;f.check.receipt.receipt_sha256=D(unsigned);assert.notEqual(binding(f),null);assert.equal(project(f),null);
  }
  const f=fixture();f.selection.candidate.revision=2;assert.equal(project(f),null);
});
test('projected evidence rejects stale manifest, scope, source, policy and wrong byte length',()=>{
  for(const change of [f=>{f.selection.desk_scope=D('other')},f=>{f.selection.desk_attempt_id='other'},f=>{f.selection.manifest_sha256=H('other')},f=>{f.selection.candidate.source.sha256=H('other')},f=>{f.selection.candidate.source.size_bytes=f.candidate.source.length},f=>{f.selection.candidate.checker_policy_sha256=H('other')}]){
    const f=fixture();change(f);f.selection.candidate_sha256=H(f.selection.candidate);assert.equal(project(f),null);
  }
});
test('fixture execution, insufficient official evidence and failure cannot become accepted proof',()=>{
  const f=fixture();f.check.receipt.execution='fixture';let {receipt_sha256,...unsigned}=f.check.receipt;f.check.receipt.receipt_sha256=D(unsigned);f.selection.receipt_sha256='sha256:'+f.check.receipt.receipt_sha256;assert.equal(project(f),null);
  const g=fixture();g.official=()=>false;assert.equal(project(g),null);
  const h=fixture();h.check.receipt.verdict='rejected';({receipt_sha256,...unsigned}=h.check.receipt);h.check.receipt.receipt_sha256=D(unsigned);h.selection.receipt_sha256='sha256:'+h.check.receipt.receipt_sha256;assert.equal(project(h).verdict,'fail');
  const k=fixture();k.check.receipt.verdict='fault';({receipt_sha256,...unsigned}=k.check.receipt);k.check.receipt.receipt_sha256=D(unsigned);k.selection.receipt_sha256='sha256:'+k.check.receipt.receipt_sha256;assert.equal(project(k).verdict,'unknown');
});
