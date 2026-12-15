import assert from 'node:assert/strict';
import test from 'node:test';
import { getBackroomManifest, listBackroomManifests, loadBackroomCatalogue } from '../src/duty-catalogue.ts';

test('mutating a returned manifest does not rewrite the cached catalogue', () => {
  const manifest = getBackroomManifest('AL1C3-00');
  const duties = [...manifest.custodian.duties];
  manifest.custodian.duties.push('Unapproved extra duty');
  manifest.custodian.name = 'Changed';

  const again = getBackroomManifest('AL1C3-00');
  assert.deepEqual(again.custodian.duties, duties);
  assert.notEqual(again.custodian.name, 'Changed');
});

test('mutating a returned catalogue or list does not shrink the cached catalogue', () => {
  const catalogue = loadBackroomCatalogue();
  const count = catalogue.manifests.length;
  catalogue.manifests.pop();
  const listed = listBackroomManifests() as unknown[];
  listed.pop();

  assert.equal(loadBackroomCatalogue().manifests.length, count);
  assert.equal(listBackroomManifests().length, count);
});
