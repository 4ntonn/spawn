import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { coordinateKnowledgeFork, verifiedKnowledgeForkPort } from '../src/backroom-privacy/knowledge-fork-coordinator.ts';

// Full source gate only: the qualification driver pins the clean Rings checkout
// and builds its package first. Never substitute a mock SDK in this test.
assert.equal(process.argv.length, 3, 'Pass the qualified Rings backrooms package directory');
const rings = resolve(process.argv[2]);
const sdk = await import(pathToFileURL(resolve(rings, 'dist/client/index.js')).href);
const vectors = JSON.parse(readFileSync(resolve(rings, 'tests/fixtures/knowledge-v1.vectors.json'), 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('real Rings canonical release and private object openings admit exact native fork pins', async () => {
  const envelope = structuredClone(vectors.baseEnvelope), revision = await sdk.createKnowledgeBinding({purpose:'record_revision',id:'record-001-r0'},envelope);
  const content = vectors.bindings.find(item=>item.id==='content-001').opening;
  const lessonBytes = new TextEncoder().encode(content.value);
  const workflowBytes = new TextEncoder().encode('{"crop":0.125,"steps":["review"]}');
  const workflow = await sdk.createKnowledgeBinding({purpose:'artifact',id:'workflow-v3'},await sdk.describeReleaseBytes('application/json',workflowBytes));
  const policy = async id => (await sdk.createKnowledgeBinding({purpose:'policy',id},'synthetic-policy')).binding;
  const rights = {ownerId:'donor',rightsDecision:await policy('rights'),license:envelope.rights.license,attribution:envelope.evaluation.ownerAcceptance.receipt};
  const recipient={ownerId:'recipient',projectId:'recipient-project'};
  const release = {schemaVersion:sdk.KNOWLEDGE_RELEASE_VERSION,authority:'context_only',releaseId:'release-001',source:{ownerId:'donor',projectId:'donor-project',roomId:envelope.record.roomId},recipient:{...recipient,audienceId:'owner-001'},purpose:'derive',grant:await policy('grant'),releaseDecision:await policy('release-decision'),issuedAt:'1795435201000',expiresAt:'1795435300000',forkMode:'accepted_knowledge',childState:'inactive',exclusions:[...sdk.KNOWLEDGE_RELEASE_EXCLUSIONS],selection:[{...rights,kind:'knowledge',selectionId:'a-record',dependencies:['b-workflow'],revision:{roomId:envelope.record.roomId,recordId:envelope.record.recordId,revision:envelope.record.revision,binding:revision.binding},content:envelope.record.content.binding,sourcePolicy:envelope.rights.policy},{...rights,kind:'workflow',selectionId:'b-workflow',dependencies:[],libraryId:'existing-library-entry',revision:'3',definition:workflow.binding}]};
  const canonical=sdk.encodeKnowledgeReleaseSelection(release),request={releaseId:release.releaseId,manifestSha256:hash(canonical)};
  const objects=new Map([['a-record',{bytes:lessonBytes,openings:{kind:'knowledge',revision:revision.opening,content}}],['b-workflow',{bytes:workflowBytes,openings:{kind:'artifact',object:workflow.opening}}]]);
  let allocated=0, retained=null, ready=null, authorized=true, corrupt=false;
  const staged=new Map();
  // Synthetic canonical authority and reservation store: only the SDK/bridge is
  // real here. Native signed grants, custody and Worker durability remain open.
  const host={now:()=> '1795435202000',async readOriginal(s,r){assert.deepEqual(s,recipient);assert.deepEqual(r,request);return authorized?(ready??(retained?{state:'reserved',reservation:retained}:{state:'absent'})):{state:'refused',reason:'not_authorized'};},async readManifest(){return {state:'available',canonical};},async authorize(){return authorized?{state:'current',fence:'fence-1'}:{state:'refused'};},async readObject(s,r,id){const original=objects.get(id);return {state:'available',...original,bytes:corrupt&&id==='b-workflow'?new Uint8Array(original.bytes.length):original.bytes};},async reserveVerified(s,r,text,fence,pins){assert.equal(text,canonical);assert.equal(fence,'fence-1');allocated++;retained={operationId:'operation-001',recipient:s,...r,fence,objects:structuredClone(pins)};return {state:'reserved',reservation:retained};},async readSelected(r,o){return {state:'available',bytes:objects.get(o.selectionId).bytes};},async stageSelected(r,o,bytes){staged.set(o.selectionId,new Uint8Array(bytes));return 'staged';},async commitInactive(r){ready={state:'ready',operationId:r.operationId,childId:'fresh-child',active:false};return ready;},async refuseInvalid(){return {state:'refused',reason:'invalid_selection'};}};
  const run=()=>coordinateKnowledgeFork(verifiedKnowledgeForkPort(sdk,host),recipient,request);
  corrupt=true;assert.deepEqual(await run(),{state:'refused',reason:'invalid_selection'});assert.equal(allocated,0);
  corrupt=false;assert.deepEqual(await run(),{state:'ready',operationId:'operation-001',childId:'fresh-child',active:false});
  assert.deepEqual(retained.objects,[...objects].map(([selectionId,object])=>({selectionId,sha256:hash(object.bytes),bytes:object.bytes.length})));
  for(const [id,object] of objects)assert.deepEqual(staged.get(id),object.bytes);
  assert.equal((await run()).childId,'fresh-child');assert.equal(allocated,1);
  authorized=false;assert.deepEqual(await run(),{state:'refused',reason:'not_authorized'});
});
