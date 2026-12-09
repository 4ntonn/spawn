import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { parseBinding, type AcceptedWorkPreference } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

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
  objectSha256: hash('preference-text'),
  acceptedRevision: hash('verified-local-revision'),
  reviewReceipt: hash('review'),
  acceptanceReceipt: hash('local-acceptance'),
  authorityReceipt: hash('authority'),
};

test('parseBinding rejects inherited or accessor work_preference, source, and recipient objects', async () => {
  const binding = await fixtureBinding('pref_own_data', { work_preference: pin });

  // Inherited work_preference object
  assert.throws(
    () => parseBinding({ ...binding, work_preference: Object.create(pin) }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  // Plain-shaped copy with a non-Object prototype on work_preference
  assert.throws(
    () => parseBinding({ ...binding, work_preference: Object.assign(Object.create({ extra: true }), pin) }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  // Inherited nested source object
  assert.throws(
    () => parseBinding({ ...binding, work_preference: { ...pin, source: Object.create(pin.source) } }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  // Inherited nested recipient object
  assert.throws(
    () => parseBinding({ ...binding, work_preference: { ...pin, recipient: Object.create(pin.recipient) } }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  // Getter accessor on work_preference must not be invoked
  let getterCalled = false;
  const withGetter = { ...binding };
  delete (withGetter as Record<string, unknown>).work_preference;
  Object.defineProperty(withGetter, 'work_preference', {
    enumerable: true,
    get() {
      getterCalled = true;
      return pin;
    },
  });
  assert.throws(() => parseBinding(withGetter), /^Error: NATIVE_BINDING_INVALID$/);
  assert.equal(getterCalled, false);

  // Plain own-data binding (including null-prototype nested objects) remains valid
  const nullProtoPref = Object.assign(Object.create(null), pin, {
    source: Object.assign(Object.create(null), pin.source),
    recipient: Object.assign(Object.create(null), pin.recipient),
  });
  assert.deepEqual(parseBinding({ ...binding, work_preference: nullProtoPref }, binding.binding_ref), binding);
});
