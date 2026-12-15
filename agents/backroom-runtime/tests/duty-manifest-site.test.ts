import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { loadBackroomCatalogue } from '../src/duty-catalogue.ts';
import { backroomManifestSchema } from '../src/duty-contracts.ts';

test('a duty manifest campus and video tool agree with its site and archetype', () => {
  const catalogue = loadBackroomCatalogue();
  const manifest = catalogue.manifests[0]!;
  assert.equal(v.safeParse(backroomManifestSchema, manifest).success, true);
  const wrongCampus = structuredClone(manifest);
  wrongCampus.campus_id = wrongCampus.campus_id === 'C01' ? 'C02' : 'C01';
  assert.equal(v.safeParse(backroomManifestSchema, wrongCampus).success, false);
  const nonVideo = catalogue.manifests.find((entry) => entry.archetype !== 'video')!;
  assert.equal(
    v.safeParse(backroomManifestSchema, { ...nonVideo, video_tool: 'clips' }).success,
    false,
  );
  assert.equal(v.safeParse(backroomManifestSchema, nonVideo).success, true);
});
