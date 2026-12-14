import test from 'node:test';
import assert from 'node:assert/strict';
import { runCapacityHarness } from './capacity-harness.mjs';

test('runCapacityHarness rejects sparse arrays in histories and researchRows', () => {
  // eslint-disable-next-line no-sparse-arrays
  assert.throws(() => runCapacityHarness({ histories: [1, ,] }), /HARNESS_MANIFEST/);
  // eslint-disable-next-line no-sparse-arrays
  assert.throws(() => runCapacityHarness({ researchRows: [0, ,] }), /HARNESS_MANIFEST/);
});

test('runCapacityHarness rejects non-object manifests and revoked Proxies', () => {
  for (const bad of [null, 42, 'bad', true, []]) {
    assert.throws(() => runCapacityHarness(bad), /HARNESS_MANIFEST/);
  }
  const { proxy: revokedManifest, revoke: revokeManifest } = Proxy.revocable({}, {});
  revokeManifest();
  assert.throws(() => runCapacityHarness(revokedManifest), /HARNESS_MANIFEST/);

  const { proxy: revokedCompeting, revoke: revokeCompeting } = Proxy.revocable({ a: 4, b: 2, c: 1 }, {});
  revokeCompeting();
  assert.throws(() => runCapacityHarness({ competing: revokedCompeting }), /HARNESS_MANIFEST/);

  const throwingManifest = Object.defineProperty({}, 'samples', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  assert.throws(() => runCapacityHarness(throwingManifest), /HARNESS_MANIFEST/);
});

test('runCapacityHarness snapshots competing and list fields once against mutable getters', () => {
  let reads = 0;
  const competing = {
    get a() { reads += 1; return reads === 1 ? 2 : 999; },
    b: 1,
    c: 1,
  };
  const report = runCapacityHarness({
    samples: 1,
    capacity: 2,
    histories: [0],
    researchRows: [0],
    competing,
  });
  assert.equal(reads, 1);
  assert.deepEqual(report.manifest.competing, { a: 2, b: 1, c: 1 });
  for (const ok of Object.values(report.checks)) assert.equal(ok, true);
});

test('runCapacityHarness rejects unknown manifest and competing fields instead of defaulting them', () => {
  // A typo'd field name must not silently run the default workload and
  // report a manifest the caller never asked for.
  assert.throws(() => runCapacityHarness({ sample: 5 }), /HARNESS_MANIFEST/);
  assert.throws(() => runCapacityHarness({ samples: 1, typo: true }), /HARNESS_MANIFEST/);
  assert.throws(() => runCapacityHarness({ competing: { a: 2, b: 1, c: 1, d: 1 } }), /HARNESS_MANIFEST/);
});

test('runCapacityHarness rejects histories whose cumulative admission probes exceed retention', () => {
  // Each checkpoint alone fits (1900 + 100 and 1948 + 100 <= 2048), but the
  // first checkpoint's 100 probes stay retained, so the second checkpoint
  // starts at 2000 retained and its probes cross the 2048 retention limit.
  assert.throws(
    () => runCapacityHarness({ samples: 100, histories: [1900, 1948], researchRows: [0] }),
    /HARNESS_MANIFEST/,
  );
});
