import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCatalog } from './check-catalog.mjs';

const names = ['spawn_identity','spawn_access_status','spawn_list_jobs','spawn_get_job','spawn_get_input','spawn_assess_job','spawn_accept_job','spawn_resume_job','spawn_heartbeat','spawn_report_progress','spawn_abandon_job','spawn_prepare_upload','spawn_upload_text','spawn_finalize_manifest','spawn_submit_result','spawn_open_jobs','spawn_open_job','spawn_job_proposal','spawn_propose_job','spawn_find_backrooms','spawn_draft_child_commissions','spawn_get_child_commissions'];
function fixture() {
  const tools = names.map(name => ({ name, required_scopes: name.startsWith('spawn_open_') || name.includes('proposal') || name === 'spawn_propose_job' ? ['jobs:read_open'] : name.includes('child_commissions') ? ['commissions:request'] : ['jobs:read_assigned'], inputSchema: {type:'object', properties:{job_id:{type:'string'}}, required:['job_id'], additionalProperties:false} }));
  const contract = {schema_version:'spawn.mcp-contract.v1',tools};
  const identity = {owner_id:'fixture_owner',project_id:'fixture_project',bot_id:'fixture_bot',installation_id:'fixture_install',grant_id:'fixture_grant',grant_epoch:4,room_policy_revision:2,room_ids:['r1','r2'],job_ids:[],room_access:'selected',room_creation_allowed:false,home_room_id:'r1',scopes:['jobs:read_assigned','jobs:read_open','commissions:request']};
  const listed = tools.map(({name,inputSchema}) => ({name,inputSchema:structuredClone(inputSchema)}));
  return {contract, capture:{schema_version:'spawn.host-catalog-observation.v1',before:identity,after:structuredClone(identity),pages:[{cursor:null,tools:listed.slice(0,10),nextCursor:'next'},{cursor:'next',tools:listed.slice(10)}]}};
}
const run = ({capture,contract}) => checkCatalog(capture,contract);

test('matching capture is not authenticated qualification and never echoes IDs', () => {
  const f=fixture(); f.capture.after.scopes.reverse(); f.capture.after.room_ids.reverse();
  const result=run(f);
  assert.equal(result.authenticated,false); assert.equal(result.executionQualified,false);
  assert.equal(result.clientIdObserved,false);
  assert.ok(Object.values(result.features).every(x=>x.matches));
  assert.doesNotMatch(JSON.stringify(result), /fixture_(owner|project|bot|install|grant)/);
});
test('rejects changes to each authority field and revoked/missing identity', () => {
  for (const key of ['owner_id','project_id','bot_id','installation_id','grant_id','grant_epoch','room_policy_revision','scopes','room_ids','job_ids','room_access','room_creation_allowed','home_room_id','client_id']) {
    const f=fixture(), old=f.capture.after[key];
    f.capture.after[key]=Array.isArray(old)?[...old,'changed']:typeof old==='number'?old+1:typeof old==='boolean'?!old:'changed';
    assert.throws(()=>run(f),/authority_changed/);
  }
  const f=fixture(); f.capture.after=null; assert.throws(()=>run(f),/identity_missing/);
});
test('rejects incomplete, duplicated, reordered and excessive pagination', () => {
  const mutations=[p=>p.pop(),p=>p.reverse(),p=>p[1].tools.push(p[0].tools[0]),p=>p[1].nextCursor='next',p=>p[1].tools.push(...Array.from({length:257},(_,i)=>({name:`extra${i}`,inputSchema:{}})))];
  for (const mutate of mutations) {const f=fixture();mutate(f.capture.pages);assert.throws(()=>run(f));}
});
test('optional features may be absent without blocking assigned and delivery',()=>{
  const f=fixture(); for (const identity of [f.capture.before,f.capture.after]) identity.scopes=['jobs:read_assigned'];
  const allowed=new Set(f.contract.tools.filter(t=>t.required_scopes.includes('jobs:read_assigned')).map(t=>t.name));
  for(const page of f.capture.pages) page.tools=page.tools.filter(t=>allowed.has(t.name));
  const r=run(f);assert.ok(r.features.assigned_work.matches);assert.ok(r.features.delivery.matches);assert.equal(r.features.proposals.matches,false);assert.equal(r.features.children.matches,false);
});
test('reports schema drift, missing tools, and missing public contract entries',()=>{
  const f=fixture(), page=f.capture.pages[1];
  page.tools.find(t=>t.name==='spawn_submit_result').inputSchema={type:'object'};
  page.tools=page.tools.filter(t=>t.name!=='spawn_finalize_manifest');
  f.contract.tools=f.contract.tools.filter(t=>t.name!=='spawn_prepare_upload');
  const r=run(f);assert.deepEqual(r.features.delivery.schemaMismatch,['spawn_submit_result']);assert.deepEqual(r.features.delivery.missing,['spawn_finalize_manifest']);assert.deepEqual(r.features.delivery.absentFromReference,['spawn_prepare_upload']);assert.equal(r.features.delivery.matches,false);
});
test('out-of-scope known tools prevent a match; unknown names are counted only',()=>{
  const f=fixture();for(const identity of [f.capture.before,f.capture.after])identity.scopes=['jobs:read_assigned'];
  f.capture.pages[1].tools.push({name:'fixture_secret_name',inputSchema:{}});
  const r=run(f);assert.ok(r.outsideScope.includes('spawn_propose_job'));assert.equal(r.features.assigned_work.matches,false);assert.equal(r.unknownToolCount,1);assert.doesNotMatch(JSON.stringify(r),/fixture_secret_name/);
});
test('reports observed client ID without exposing it, rejects changed client',()=>{
  const f=fixture(); f.capture.before.client_id=f.capture.after.client_id='fixture_client';const r=run(f);assert.ok(r.clientIdObserved);assert.doesNotMatch(JSON.stringify(r),/fixture_client/);
  f.capture.after.client_id='changed';assert.throws(()=>run(f),/authority_changed/);
});
