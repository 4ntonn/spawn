import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MONID_EFFECT_CLASSES,
  MONID_KNOWN_PROFILE_VERSIONS,
  MONID_KNOWN_REQUIREMENT_VERSIONS,
  MONID_KNOWN_ROUTE_VERSIONS,
} from '../src/monid-contracts.ts';

test('known Monid versions and effect classes cannot be widened through their exports', () => {
  for (const value of [
    MONID_KNOWN_PROFILE_VERSIONS,
    MONID_KNOWN_ROUTE_VERSIONS,
    MONID_KNOWN_REQUIREMENT_VERSIONS,
    MONID_EFFECT_CLASSES,
  ]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() =>
    (MONID_KNOWN_PROFILE_VERSIONS as unknown as string[]).push('evil.v9'),
  );
  assert.throws(() =>
    (MONID_EFFECT_CLASSES as unknown as string[]).push('unbounded'),
  );
  assert.deepEqual([...MONID_KNOWN_PROFILE_VERSIONS], [
    'spawn.monid-capability-profile.v1',
  ]);
  assert.equal(MONID_EFFECT_CLASSES.length, 5);
});
