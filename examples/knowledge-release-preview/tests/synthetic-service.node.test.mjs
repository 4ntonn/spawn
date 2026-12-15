import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyntheticService, fixtureSource } from '../src/synthetic-service.ts';
import { makeReleasePreviewRequest, readReleaseCatalog, readReleasePreview } from '../../../protocol/src/features/rooms/knowledgeReleasePreview.ts';
const signal = new AbortController().signal;
const setup=()=>{let clock=1000;return {service:createSyntheticService(fixtureSource,()=>clock),advance:n=>clock+=n,now:()=>clock};};
async function preview(f,offer='knowledge',selection=['workflow-1','knowledge-1']) {
  const catalog=readReleaseCatalog(await f.service.port.list(fixtureSource,signal),fixtureSource,f.now());
  const request=makeReleasePreviewRequest(catalog,offer,selection,f.now());
  return readReleasePreview(await f.service.port.preview(request,signal),request,f.now(),catalog.expiresAt);
}
test('separate release, receiving review, inactive child and fresh admission; no donor state',async()=>{
  const f=setup(),s=f.service,p=await preview(f);
  for (const action of ['review','accept','admit','reuse']) assert.throws(()=>s.act(action));
  s.act('release',p);assert.equal(s.snapshot().child,null);s.act('review');assert.equal(s.snapshot().child,null);
  assert.throws(()=>s.act('admit'));s.act('accept');const child=s.snapshot().child;
  assert.deepEqual(child,{childId:'fixture-new-child',ownerId:'fixture-recipient-owner',projectId:'fixture-recipient-project',active:false});
  assert.equal(s.snapshot().admission,null);s.act('admit');s.act('reuse');assert.equal(s.snapshot().child.active,false);
  assert.deepEqual(s.snapshot().admission,{taskId:'fixture-new-task',authority:'fresh-recipient-fixture'});
  assert.deepEqual(s.snapshot().receipts.map(r=>r.action),['release','review','accept','admit','reuse']);
});
test('correction and revocation prevent new reuse without changing receipts or child',async()=>{
  const f=setup(),s=f.service,p=await preview(f);s.act('release',p);s.act('review');s.act('accept');s.act('admit');s.act('reuse');const original=s.snapshot();
  s.act('correct');assert.throws(()=>s.act('reuse'));s.act('revoke');assert.throws(()=>s.act('reuse'));
  assert.deepEqual(s.snapshot().receipts.slice(0,original.receipts.length),original.receipts);assert.deepEqual(s.snapshot().child,original.child);
});
test('reject unselected dependency, changed recipient and expired preview',async()=>{
  const f=setup(),s=f.service;
  await assert.rejects(preview(f,'knowledge',['knowledge-1']));const p=await preview(f);
  const wrong=structuredClone(p);wrong.request.recipient.ownerId='different';assert.throws(()=>s.act('release',wrong));
  f.advance(60001);assert.throws(()=>s.act('release',p));assert.equal(s.snapshot().phase,'selection');
});
test('team workflow export excludes knowledge; selecting old catalog or revoked release refuses',async()=>{
  const f=setup(),s=f.service,p=await preview(f,'template',['workflow-1','agent-1']);
  assert.ok(p.request.selection.every(i=>i.selectionId!=='knowledge-1'));
  const latest=await preview(f,'template',['workflow-1']);assert.throws(()=>s.act('release',p));s.act('release',latest);s.act('revoke');assert.throws(()=>s.act('review'));
});
test('aborted and wrong source requests are refused; snapshot mutation cannot change state',async()=>{
  const f=setup(),s=f.service,c=new AbortController();c.abort();await assert.rejects(s.port.list(fixtureSource,c.signal));
  await assert.rejects(s.port.list({...fixtureSource,roomRevision:9},signal));const p=await preview(f);s.act('release',p);const snapshot=s.snapshot();snapshot.receipts.length=0;assert.equal(s.snapshot().receipts.length,1);
});

test('the exported fixture source cannot be rewritten for later services',()=>{
  assert.equal(Object.isFrozen(fixtureSource),true);
  assert.equal(Object.isFrozen(fixtureSource.workflow),true);
  assert.throws(()=>{fixtureSource.roomRevision=9;},TypeError);
  assert.throws(()=>{fixtureSource.workflow.libraryId='other';},TypeError);
  assert.equal(fixtureSource.roomRevision,7);
});
