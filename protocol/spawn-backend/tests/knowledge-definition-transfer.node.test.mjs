import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import vm from 'node:vm';
import {captureWorkflowDefinition,decodeRetainedDefinition} from '../src/backroom-privacy/knowledge-definition-transfer.ts';
const canonical = value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
const hash = value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const deps = {canonical,hash,parseCreatorDefinition(value){return structuredClone(value);},noSecrets:text=>!text.includes('FIXTURE_SECRET')}; // synthetic parser only; full Creator schema belongs to host
const definition = ()=>({version:1,name:'Review',preset_id:null,sources:[],nodes:[{node_id:'node-1',kind:'generate_video',prompt:'Show an example',role_id:null,recipe_id:null,reference_artifact_id:null,input_mode:'text'}]});
const room={owner_id:'source-owner',project_id:'source-project',room_id:'source-room'};
const selection=d=>({room,libraryId:'saved-workflow',definitionHash:hash(canonical(d))});
function fixture(d=definition()) {
  const s=selection(d);let checks=0,denied=false,mutate=()=>{};
  const entry={record_version:1,room_id:room.room_id,workflow_id:s.libraryId,definition_hash:s.definitionHash,definition:d,source:{run_id:'donor-run',review_hash:'donor-review'},payer:'donor-payer',credentials:'FIXTURE_SECRET',balances:123};
  const readers={workflowsForRoom(r){assert.deepEqual(r,room);return {get(roomId,libraryId){assert.equal(roomId,room.room_id);assert.equal(libraryId,s.libraryId);return entry;}};},async assertReleaseCurrent(x){assert.deepEqual(x,s);if(denied)throw Error('DENIED');if(++checks===2)mutate();}};
  return {s,entry,readers,deny:()=>{denied=true;},atRecheck:fn=>{mutate=fn;}};
}
const retained=(kind,raw)=>({selectionId:'selected',kind,sha256:hash(raw).slice(7),sizeBytes:new TextEncoder().encode(raw).length,bytes:new TextEncoder().encode(raw)});
test('existing library definition transfers exactly, never source run or donor authority',async()=>{
  const f=fixture();const out=await captureWorkflowDefinition(f.readers,deps,f.s);assert.equal(out.sha256,f.s.definitionHash.slice(7));assert.equal(new TextDecoder().decode(out.bytes),canonical(f.entry.definition));
  assert.deepEqual(decodeRetainedDefinition(deps,{...out,selectionId:'selected',kind:'workflow',sizeBytes:out.bytes.length}),{kind:'workflow',definition:f.entry.definition});assert.equal(JSON.stringify(out).includes('donor'),false);
});
test('donor references are refused instead of rewritten',async()=>{
  for(const field of ['role_id','recipe_id','reference_artifact_id','input_mode']){const d=definition();d.nodes[0][field]=field==='input_mode'?'first_frame':'donor-local';const f=fixture(d);await assert.rejects(captureWorkflowDefinition(f.readers,deps,f.s));assert.throws(()=>decodeRetainedDefinition(deps,retained('workflow',canonical(d))));}
  const d=definition();d.sources.push({source_id:'donor-local'});const f=fixture(d);await assert.rejects(captureWorkflowDefinition(f.readers,deps,f.s));
});
test('changed definition and denied rights cannot capture',async()=>{
  const f=fixture();f.atRecheck(()=>{f.entry.definition.name='Changed';});await assert.rejects(captureWorkflowDefinition(f.readers,deps,f.s));const g=fixture();g.deny();await assert.rejects(captureWorkflowDefinition(g.readers,deps,g.s),/DENIED/);
});
test('noncanonical bytes, corrupt digest and credential-like content refuse',()=>{
  const d=definition(),r=retained('workflow',canonical(d));assert.throws(()=>decodeRetainedDefinition(deps,{...r,sha256:'a'.repeat(64)}));assert.throws(()=>decodeRetainedDefinition(deps,retained('workflow',JSON.stringify(d,null,2))));d.nodes[0].prompt='FIXTURE_SECRET';assert.throws(()=>decodeRetainedDefinition(deps,retained('workflow',canonical(d))));
});
test('agent definition is inert text only, no donor key, route, identity, grant or balance',()=>{
  const d={schemaVersion:'backrooms.agent-definition.v1',name:'Critic',systemInstructions:'Evaluate exact evidence',backstory:''};assert.deepEqual(decodeRetainedDefinition(deps,retained('agent_definition',canonical(d))),{kind:'agent_definition',definition:d});for(const k of ['credentials','agent_id','grant','balance','model_route_id','job_id','session'])assert.throws(()=>decodeRetainedDefinition(deps,retained('agent_definition',canonical({...d,[k]:'donor'}))));
});
test('decodeRetainedDefinition rejects detached, out-of-bounds resized, revoked Proxy, and forged oversized subclass bytes while accepting cross-realm Uint8Array',()=>{
  const d={schemaVersion:'backrooms.agent-definition.v1',name:'Critic',systemInstructions:'Evaluate exact evidence',backstory:''};
  const base=retained('agent_definition',canonical(d));

  const ab=new ArrayBuffer(base.sizeBytes);const detached=new Uint8Array(ab);ab.transfer();
  assert.throws(()=>decodeRetainedDefinition(deps,{...base,bytes:detached}),/KNOWLEDGE_DEFINITION_IMPORT_REFUSED/);

  const rab=new ArrayBuffer(base.sizeBytes,{maxByteLength:base.sizeBytes+16});const oob=new Uint8Array(rab,0,base.sizeBytes);rab.resize(2);
  assert.throws(()=>decodeRetainedDefinition(deps,{...base,bytes:oob}),/KNOWLEDGE_DEFINITION_IMPORT_REFUSED/);

  const {proxy:revoked,revoke}=Proxy.revocable(new Uint8Array(base.bytes),{});revoke();
  assert.throws(()=>decodeRetainedDefinition(deps,{...base,bytes:revoked}),/KNOWLEDGE_DEFINITION_IMPORT_REFUSED/);

  class ForgedOversized extends Uint8Array { get length(){ return base.sizeBytes; } }
  assert.throws(()=>decodeRetainedDefinition(deps,{...base,bytes:new ForgedOversized(40000)}),/KNOWLEDGE_DEFINITION_IMPORT_REFUSED/);

  const crossRealm=vm.runInNewContext(`new Uint8Array(${JSON.stringify([...base.bytes])})`);
  assert.deepEqual(decodeRetainedDefinition(deps,{...base,bytes:crossRealm}),{kind:'agent_definition',definition:d});
});
