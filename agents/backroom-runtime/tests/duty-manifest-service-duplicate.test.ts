import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { getBackroomManifest, loadBackroomCatalogue } from '../src/duty-catalogue.ts';
import { backroomManifestSchema } from '../src/duty-contracts.ts';

test('a manifest cannot list one service id twice', () => {
  const manifest = structuredClone(getBackroomManifest('AL1C3-00'));
  const duplicate = structuredClone(manifest.services[0]);
  duplicate.title = 'A second offer under the same service id';
  duplicate.base_price_micro_usd = '999000000';
  manifest.services.push(duplicate);
  const result = v.safeParse(backroomManifestSchema, manifest);
  assert.equal(result.success, false);
  if (!result.success)
    assert.ok(result.issues.some(issue => issue.message === 'DUPLICATE_BACKROOM_SERVICE_ID'));
});

test('distinct service ids and the published catalogue still parse', () => {
  const manifest = structuredClone(getBackroomManifest('AL1C3-00'));
  const second = structuredClone(manifest.services[0]);
  second.service_id = `${second.service_id}-second`;
  manifest.services.push(second);
  assert.equal(v.parse(backroomManifestSchema, manifest).services.length, 2);
  assert.equal(loadBackroomCatalogue().manifests.length, 111);
});
