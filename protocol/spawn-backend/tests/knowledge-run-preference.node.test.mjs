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
