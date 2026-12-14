import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { getBackroomManifest } from '../src/duty-catalogue.ts';
import { backroomManifestSchema } from '../src/duty-contracts.ts';

function manifest() {
  return structuredClone(getBackroomManifest('AL1C3-00'));
}

test('a manifest skill names one service in the manifest, once', () => {
  assert.equal(v.safeParse(backroomManifestSchema, manifest()).success, true);

  const duplicated = manifest();
  duplicated.skills.push(structuredClone(duplicated.skills[0]!));
  assert.equal(v.safeParse(backroomManifestSchema, duplicated).success, false);

  const dangling = manifest();
  dangling.skills[0]!.service_id = 'no-such-service';
  assert.equal(v.safeParse(backroomManifestSchema, dangling).success, false);

  const repeatedDigest = manifest();
  repeatedDigest.skills[0]!.dependency_digests = [
    repeatedDigest.skills[0]!.dependency_digests[0]!,
    repeatedDigest.skills[0]!.dependency_digests[0]!,
  ];
  assert.equal(v.safeParse(backroomManifestSchema, repeatedDigest).success, false);
});
