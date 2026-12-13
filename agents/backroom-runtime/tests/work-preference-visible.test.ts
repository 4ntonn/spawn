import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { NativeRuntimeBridge } from '../src/bridge.ts';
import type { AcceptedWorkPreference, NativeAuthority } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';
import { preferenceTaskMessage } from '../src/work-preference.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const pinFor = (text: string): AcceptedWorkPreference => ({
  version: 'spawn.accepted-work-preference.v1',
  selectionId: 'preference', releaseId: 'release', operationId: 'delivery',
  source: { ownerId: 'source', projectId: 'project', roomId: hash('room') },
  recipient: { ownerId: 'recipient', projectId: 'other-project', audienceId: 'reviewers' },
  childId: 'child', manifestSha256: hash('manifest'),
  revisionBindingDigest: hash('blinded-record'), objectSha256: hash(text),
  acceptedRevision: hash('verified-local-revision'), reviewReceipt: hash('review'),
  acceptanceReceipt: hash('local-acceptance'), authorityReceipt: hash('authority'),
});

// The serialized message is the dispatched user task plus the quoted
// preference. A blank-rendering task dispatches a funded run with no work
// request, and a blank-rendering preference quotes guidance that renders as
// nothing; both were accepted when the pin hash matched the blank text.
test('preferenceTaskMessage refuses a blank-rendering task', () => {
  const text = 'Prefer concise checklists.';
  for (const task of ['   ', '\n\t ', '\u200b', '\u2060\ufeff', '\u2800', '\u200c', '\u200d', '\u00ad', '\u034f', '\u115f\u1160', '\u3164', '\uffa0', '\ufe0f', '\u0000', '\uFFF9', '\uFFFA\uFFFB', '\u{13430}', '\u{1343F}']) {
    assert.throws(
      () => preferenceTaskMessage(task, text, pinFor(text)),
      /NATIVE_PREFERENCE_TASK_INVALID/,
      JSON.stringify(task),
    );
  }
});

test('preferenceTaskMessage refuses a blank-rendering preference text', () => {
  for (const text of ['   ', '\u200b', '\u2060\ufeff', '\u2800', '\u200c', '\uFFF9', '\u{13430}']) {
    assert.throws(
      () => preferenceTaskMessage('run checks', text, pinFor(text)),
      /NATIVE_PREFERENCE_CONTENT_CHANGED/,
      JSON.stringify(text),
    );
  }
});

test('preferenceTaskMessage still serializes a visible task and preference', () => {
  const text = 'Prefer concise checklists.';
  assert.deepEqual(JSON.parse(preferenceTaskMessage('run checks', text, pinFor(text))), {
    task: 'run checks',
    work_preference: { kind: 'preference', authority: 'context_only', text },
  });
});

test('bridge refuses a blank-rendering preference task before preparing intent, retained read/abort still work', async () => {
  const text = 'Prefer concise checklists.';
  const binding = await fixtureBinding('preference_blank', {
    message: '\u2800', work_preference: pinFor(text),
  });
  const receipt = { submissionId: 'sub', uid: 'original', acceptedAt: '2026-12-01T00:00:00.000Z' };
  const calls = { preparePreference: 0, prepare: 0, dispatch: 0, admission: 0, stop: 0, abort: 0 };
  const authority = {
    resolveWork: async () => binding,
    preparePreferenceDispatch: async () => { calls.preparePreference++; return text; },
    prepareDispatch: async () => { calls.prepare++; },
    recordAdmission: async () => { calls.admission++; },
    readAdmission: async () => receipt,
    readPreferenceAdmission: async () => receipt,
    stop: async () => { calls.stop++; },
  } as unknown as NativeAuthority;
  const bridge = new NativeRuntimeBridge(authority, () => ({
    async dispatch() { calls.dispatch++; return receipt; },
    async read() { return 'retained transcript'; },
    async abort() { calls.abort++; },
  }));
  // The dispatch binding schema refuses the blank command first.
  await assert.rejects(bridge.send(binding.binding_ref), { name: 'ValiError' });
  assert.deepEqual(
    { preparePreference: calls.preparePreference, prepare: calls.prepare,
      dispatch: calls.dispatch, admission: calls.admission },
    { preparePreference: 0, prepare: 0, dispatch: 0, admission: 0 });
  assert.equal(await bridge.read(binding.binding_ref, receipt.submissionId), 'retained transcript');
  await bridge.abort(binding.binding_ref);
  assert.equal(calls.stop, 1);
  assert.equal(calls.abort, 1);
});
