import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { applyRecipientCommand, initialRecipientState } from '../src/backroom-privacy/knowledge-recipient-lifecycle.ts';
import { buildAcceptedPreferencePin } from '../src/backroom-privacy/knowledge-run-preference.ts';

const hash = value => createHash('sha256').update(value).digest('hex');
const scope = { ownerId: 'recipient', projectId: 'project', childId: 'local-child' };
const text = 'Number each handoff item.';
const view = {
  selectionId: 'sel', operationId: 'op', releaseId: 'release', mediaType: 'text/plain', purpose: 'retrieve', text,
  source: { ownerId: 'donor', projectId: 'donor-project', roomId: hash('room') },
  recipient: { ownerId: scope.ownerId, projectId: scope.projectId, audienceId: 'team' },
  manifestSha256: hash('manifest'), revisionBindingDigest: hash('signed blinded revision'), objectSha256: hash(text),
};

test('only the locally reviewed, separately accepted candidate and its exact selected source revision can be pinned', async () => {
  const source = { releaseDigest: view.manifestSha256, revisionDigest: view.revisionBindingDigest };
  const acceptedRevision = hash('local revision'), reviewReceipt = hash('review');
  let state = initialRecipientState(view.objectSha256, [source]);
  const port = { async transact(authorizedScope, _command, _key, _fingerprint, apply) {
    assert.deepEqual(authorizedScope, scope);
    const applied = apply(state);
    state = applied.next;
    return applied.reply;
  } };
  const build = (selected = view) => buildAcceptedPreferencePin(scope, state, selected);
  assert.throws(() => build(), /WORK_PREFERENCE_NOT_ACCEPTED/);
  assert.equal((await applyRecipientCommand(port, scope, { kind: 'review', id: 'critic', review: {
    candidate: view.objectSha256, predecessor: null, epoch: 0, sources: [source], reviewReceipt, verdict: 'supports',
  } })).state, 'reviewed');
  assert.throws(() => build(), /WORK_PREFERENCE_NOT_ACCEPTED/);
  assert.equal((await applyRecipientCommand(port, scope, { kind: 'accept', id: 'accept', candidate: view.objectSha256,
    predecessor: null, epoch: 0, reviewReceipt, revision: acceptedRevision, acceptanceReceipt: hash('accept'),
    authorityReceipt: hash('authority'),
  })).state, 'accepted');

  // A derived candidate has another dependency whose current use rights this single-source operation cannot check.
  const other = { releaseDigest: hash('another release'), revisionDigest: hash('another source') };
  const multiSourceState = { ...state, accepted: { ...state.accepted, sources: [source, other] } };
  assert.throws(() => buildAcceptedPreferencePin(scope, multiSourceState, view), /WORK_PREFERENCE_NOT_ACCEPTED/);

  const pin = build();
  assert.equal(pin.acceptedRevision, acceptedRevision);
  assert.equal(pin.reviewReceipt, reviewReceipt);
  assert.equal(pin.objectSha256, hash(text));
  assert.equal(pin.revisionBindingDigest, source.revisionDigest);
  assert.ok(!JSON.stringify(pin).includes(text));
  for (const mismatch of [
    { operationId: view.operationId, selectionId: 'second-record-same-text', revisionBindingDigest: hash('different record revision') },
    { objectSha256: hash('changed text') }, { text: 'Changed text.' }, { manifestSha256: hash('different release') }, { purpose: 'evaluate' },
    { mediaType: 'application/json' }, { recipient: { ...view.recipient, ownerId: 'other' } },
    { recipient: { ...view.recipient, projectId: 'other' } },
  ]) assert.throws(() => build({ ...view, ...mismatch }), /WORK_PREFERENCE_NOT_ACCEPTED/);

  assert.equal((await applyRecipientCommand(port, scope, { kind: 'correction', id: 'notice', target: source,
    noticeReceipt: hash('notice'), authorityReceipt: hash('authority'), correction: 'retracted', replacement: null,
  })).state, 'correction_recorded');
  assert.throws(() => build(), /WORK_PREFERENCE_NOT_ACCEPTED/);
});

test('a preference superseded before acceptance can be reviewed, accepted and pinned with its replacement text', async () => {
  const original = { releaseDigest: view.manifestSha256, revisionDigest: view.revisionBindingDigest };
  const replacementText = 'Number and date each handoff item.';
  const replacementView = { ...view, text: replacementText, objectSha256: hash(replacementText),
    manifestSha256: hash('replacement manifest'), revisionBindingDigest: hash('replacement signed blinded revision') };
  const replacement = { releaseDigest: replacementView.manifestSha256, revisionDigest: replacementView.revisionBindingDigest };
  let state = initialRecipientState(view.objectSha256, [original]);
  const port = { async transact(_scope, _command, _key, _fingerprint, apply) {
    const applied = apply(state);
    state = applied.next;
    return applied.reply;
  } };
  // Before any correction the genesis candidate stays bound.
  assert.deepEqual(await applyRecipientCommand(port, scope, { kind: 'review', id: 'critic-early', review: {
    candidate: replacementView.objectSha256, predecessor: null, epoch: 0, sources: [original], reviewReceipt: hash('review'), verdict: 'supports',
  } }), { state: 'refused', reason: 'invalid' });
  // The donor supersedes the selected revision before the recipient accepts it.
  assert.deepEqual(await applyRecipientCommand(port, scope, { kind: 'correction', id: 'notice', target: original,
    noticeReceipt: hash('notice'), authorityReceipt: hash('donor authority'), correction: 'superseded', replacement,
  }), { state: 'correction_recorded', quarantined: true });
  assert.equal(state.epoch, 1);
  // Other source pins still do not match the amended genesis.
  const other = { releaseDigest: hash('another release'), revisionDigest: hash('another source') };
  assert.deepEqual(await applyRecipientCommand(port, scope, { kind: 'review', id: 'critic-other', review: {
    candidate: replacementView.objectSha256, predecessor: null, epoch: 1, sources: [other], reviewReceipt: hash('review'), verdict: 'supports',
  } }), { state: 'refused', reason: 'invalid' });
  // The candidate built from the superseded text is stale and is not accepted or reused.
  assert.deepEqual(await applyRecipientCommand(port, scope, { kind: 'review', id: 'critic-stale', review: {
    candidate: view.objectSha256, predecessor: null, epoch: 1, sources: [replacement], reviewReceipt: hash('review'), verdict: 'supports',
  } }), { state: 'refused', reason: 'invalid' });
  assert.equal(state.pending, null);
  // The replacement text is a new candidate (its own SHA-256), reviewed against the replacement pin.
  assert.deepEqual(await applyRecipientCommand(port, scope, { kind: 'review', id: 'critic', review: {
    candidate: replacementView.objectSha256, predecessor: null, epoch: 1, sources: [replacement], reviewReceipt: hash('review'), verdict: 'supports',
  } }), { state: 'reviewed', candidate: replacementView.objectSha256 });
  assert.deepEqual(await applyRecipientCommand(port, scope, { kind: 'accept', id: 'accept', candidate: replacementView.objectSha256,
    predecessor: null, epoch: 1, reviewReceipt: hash('review'), revision: hash('local revision'), acceptanceReceipt: hash('accept'),
    authorityReceipt: hash('authority'),
  }), { state: 'accepted', revision: hash('local revision') });
  const pin = buildAcceptedPreferencePin(scope, state, replacementView);
  assert.equal(pin.objectSha256, hash(replacementText));
  assert.equal(pin.revisionBindingDigest, replacement.revisionDigest);
  assert.throws(() => buildAcceptedPreferencePin(scope, state, view), /WORK_PREFERENCE_NOT_ACCEPTED/);
});
