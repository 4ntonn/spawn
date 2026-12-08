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

test('readReleaseCatalog rejects labels carrying lone surrogates, control characters, or bidi controls', () => {
  const clock = 1000;
  const digest = (char) => char.repeat(64);
  const catalogWith = (itemLabel, recipientLabel) => ({
    source: fixtureSource,
    catalogId: 'label-guard-catalog',
    expiresAt: clock + 120000,
    offers: [{
      offerId: 'knowledge',
      recipient: { ownerId: 'fixture-recipient-owner', projectId: 'fixture-recipient-project', label: recipientLabel },
      mode: 'accepted_knowledge',
      purpose: 'derive',
      items: [
        { selectionId: 'workflow-1', kind: 'workflow', label: 'Evidence review workflow', revision: '7',
          bindingDigest: digest('b'), dependencies: [], libraryId: 'fixture-saved-workflow',
          definitionHash: 'sha256:' + digest('a') },
        { selectionId: 'knowledge-1', kind: 'knowledge', label: itemLabel, revision: '3',
          bindingDigest: digest('c'), dependencies: ['workflow-1'] },
      ],
    }],
  });
  // A label is shown to the recipient when they review what is being released:
  // a lone surrogate breaks the text downstream, and a control or bidi
  // character can spoof what the item is. All three are refused, like the
  // same characters in template text and catalogue ids elsewhere.
  for (const bad of ['Verified\uD800 rule', 'Verified\u0007 rule', 'Verified\u202E rule', 'Verified\u200B rule', 'Verified\t rule', 'Verified\n rule', 'Verified\r rule']) {
    assert.throws(() => readReleaseCatalog(catalogWith(bad, 'Recipient research'), fixtureSource, clock));
    assert.throws(() => readReleaseCatalog(catalogWith('Verified extraction rule', bad), fixtureSource, clock));
  }
  assert.equal(
    readReleaseCatalog(catalogWith('Verified extraction rule', 'Recipient research'), fixtureSource, clock).catalogId,
    'label-guard-catalog');
  // A Persian label uses U+200C ZWNJ for ordinary script shaping
  // (e.g. پژوهش‌گران), not a direction override: it must be accepted.
  assert.equal(
    readReleaseCatalog(catalogWith('گزارش پژوهش‌گران', 'گروه پژوهش‌گران'), fixtureSource, clock).catalogId,
    'label-guard-catalog');
});
