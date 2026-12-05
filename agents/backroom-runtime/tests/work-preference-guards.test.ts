import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { AcceptedWorkPreference } from '../src/contracts.ts';
import { preferenceTaskMessage } from '../src/work-preference.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const text = 'Prefer concise checklists.';
const pin: AcceptedWorkPreference = {
  version: 'spawn.accepted-work-preference.v1',
  selectionId: 'preference',
  releaseId: 'release',
  operationId: 'delivery',
  source: { ownerId: 'source', projectId: 'project', roomId: hash('room') },
  recipient: { ownerId: 'recipient', projectId: 'other-project', audienceId: 'reviewers' },
  childId: 'child',
  manifestSha256: hash('manifest'),
  revisionBindingDigest: hash('blinded-record'),
  objectSha256: hash(text),
  acceptedRevision: hash('verified-local-revision'),
  reviewReceipt: hash('review'),
  acceptanceReceipt: hash('local-acceptance'),
  authorityReceipt: hash('authority'),
};

test('preferenceTaskMessage rejects missing, non-string, empty, and ill-formed task inputs', () => {
  for (const badTask of [undefined, null, '', 123, {}, ['task'], '\ud800', 'bad\udfff'] as unknown[]) {
    assert.throws(
      () => preferenceTaskMessage(badTask as string, text, pin),
      /NATIVE_PREFERENCE_TASK_INVALID/,
    );
  }
});

test('preferenceTaskMessage rejects null, non-object, inherited, or getter pin.objectSha256 with NATIVE_PREFERENCE_CONTENT_CHANGED', () => {
  const inheritedPin = Object.create({ objectSha256: hash(text) });
  let getterCalled = false;
  const getterPin = {
    get objectSha256() {
      getterCalled = true;
      return hash(text);
    },
  };
  for (const badPin of [null, undefined, 'pin', 42, [], {}, inheritedPin, getterPin] as unknown[]) {
    assert.throws(
      () => preferenceTaskMessage('run checks', text, badPin as AcceptedWorkPreference),
      /NATIVE_PREFERENCE_CONTENT_CHANGED/,
    );
  }
  assert.equal(getterCalled, false);
});

test('preferenceTaskMessage preserves valid task+preference serialization and size limit error', () => {
  const serialized = preferenceTaskMessage('run checks', text, pin);
  assert.deepEqual(JSON.parse(serialized), {
    task: 'run checks',
    work_preference: { kind: 'preference', authority: 'context_only', text },
  });
  assert.throws(
    () => preferenceTaskMessage('x'.repeat(32_769), text, pin),
    /NATIVE_PREFERENCE_TASK_TOO_LARGE/,
  );
});
