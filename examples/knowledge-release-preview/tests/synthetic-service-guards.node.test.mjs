import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyntheticService, fixtureSource } from '../src/synthetic-service.ts';
import { makeReleasePreviewRequest, readReleaseCatalog } from '../../../protocol/src/features/rooms/knowledgeReleasePreview.ts';

const signal = new AbortController().signal;
const REFUSAL = /Synthetic operation refused/;

test('createSyntheticService rejects non-function clock and non-finite/negative clock readings', async () => {
  assert.throws(() => createSyntheticService(fixtureSource, null), REFUSAL);

  for (const badNow of [() => Number.NaN, () => Number.POSITIVE_INFINITY, () => -1, () => 1.5]) {
    const service = createSyntheticService(fixtureSource, badNow);
    await assert.rejects(service.port.list(fixtureSource, signal), REFUSAL);
  }
});

test('port.list and port.preview refuse malformed request, selection items, and missing signal instead of throwing raw TypeError', async () => {
  let clock = 1000;
  const service = createSyntheticService(fixtureSource, () => clock);

  await assert.rejects(service.port.list(fixtureSource, null), REFUSAL);
  await assert.rejects(service.port.list(null, signal), REFUSAL);
  await assert.rejects(service.port.list({ ...fixtureSource, workflow: null }, signal), REFUSAL);

  const catalog = readReleaseCatalog(await service.port.list(fixtureSource, signal), fixtureSource, clock);
  const validReq = makeReleasePreviewRequest(catalog, 'knowledge', ['workflow-1', 'knowledge-1'], clock);

  await assert.rejects(service.port.preview(validReq, null), REFUSAL);
  for (const badReq of [
    null,
    undefined,
    'not-an-object',
    { offerId: 'knowledge', selection: null },
    { offerId: 'knowledge', selection: [null] },
    { offerId: 'knowledge', selection: [{}] },
  ]) {
    await assert.rejects(service.port.preview(badReq, signal), REFUSAL);
  }
});

test('port.list, preview, and release still succeed when optional source.workflow is omitted', async () => {
  const { workflow: _omitted, ...noWorkflowSource } = fixtureSource;
  let clock = 1000;
  const service = createSyntheticService(noWorkflowSource, () => clock);

  const catalog = readReleaseCatalog(await service.port.list(noWorkflowSource, signal), noWorkflowSource, clock);
  const request = makeReleasePreviewRequest(catalog, 'knowledge', ['workflow-1', 'knowledge-1'], clock);
  const preview = await service.port.preview(request, signal);
  service.act('release', preview);
  assert.equal(service.snapshot().phase, 'released');
});

test('port.preview and act(release) read the clock once per operation so monotonic clocks cannot drift mid-call', async () => {
  let nowValue = 1000;
  const stepService = createSyntheticService(fixtureSource, () => nowValue++);
  const c2 = readReleaseCatalog(await stepService.port.list(fixtureSource, signal), fixtureSource, 1000);
  const r2 = makeReleasePreviewRequest(c2, 'knowledge', ['workflow-1', 'knowledge-1'], c2.expiresAt - 1);
  const p2 = await stepService.port.preview(r2, signal);
  // Advance to the last valid millisecond before expiry; a second clock read during release would drift past expiry.
  nowValue = p2.expiresAt - 1;
  assert.doesNotThrow(() => stepService.act('release', p2));
  assert.equal(stepService.snapshot().phase, 'released');
});

test('port.list and preview bind the workflow item to a custom source workflow', async () => {
  const customSource = {
    ...fixtureSource,
    workflow: { libraryId: 'custom-saved-workflow', definitionHash: 'sha256:' + 'e'.repeat(64) },
  };
  let clock = 1000;
  const service = createSyntheticService(customSource, () => clock);

  const catalog = readReleaseCatalog(await service.port.list(customSource, signal), customSource, clock);
  const workflow = catalog.offers[0].items.find(item => item.kind === 'workflow');
  assert.equal(workflow.libraryId, 'custom-saved-workflow');
  assert.equal(workflow.definitionHash, customSource.workflow.definitionHash);

  const request = makeReleasePreviewRequest(catalog, 'knowledge', ['workflow-1', 'knowledge-1'], clock);
  const preview = await service.port.preview(request, signal);
  service.act('release', preview);
  assert.equal(service.snapshot().phase, 'released');
});
