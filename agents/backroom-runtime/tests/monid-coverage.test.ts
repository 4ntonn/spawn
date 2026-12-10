import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { coverageSummary, effectsForEvidence, renderCoverageMarkdown, roomStageRows } from '../scripts/generate-monid-coverage.mjs';
import type { MonidCoverageAtlas } from '../scripts/generate-monid-coverage.mjs';

const repoRoot = fileURLToPath(new NodeURL('../../../', import.meta.url));
const atlas: MonidCoverageAtlas = JSON.parse(readFileSync(join(repoRoot, 'backrooms', 'catalogue', 'bull-atlas.v1.json'), 'utf8'));

test('coverage summary matches the public atlas inventory', () => {
  const summary = coverageSummary(atlas);
  assert.equal(summary.version, 1);
  assert.equal(summary.rooms, 100);
  assert.equal(summary.stages, 325);
  assert.equal(summary.nonTextStages, 118);
  assert.deepEqual(summary.evidence, { text: 207, record: 98, image: 18, video: 2, other: 0 });
  assert.equal(summary.exchanges, 101);
});

test('evidence kinds map to the Monid effect classes', () => {
  assert.deepEqual(effectsForEvidence('text'), ['read']);
  assert.deepEqual(effectsForEvidence('record'), ['read', 'artifact']);
  assert.deepEqual(effectsForEvidence('image'), ['artifact']);
  assert.deepEqual(effectsForEvidence('video'), ['artifact']);
});

test('the sample room-stage coverage row is generated and truthful', () => {
  const sample = atlas.rooms.find((room) => room.id === 'FIELDNOTE-26');
  assert.ok(sample);
  const rows = roomStageRows(sample);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    roomId: 'FIELDNOTE-26',
    stageId: 'step-01',
    contributor: 'agent',
    evidence: 'record',
    contribution: 'required',
    requiredEffects: ['read', 'artifact'],
    availability: 'unavailable',
  });
  assert.equal(rows[2].contribution, 'human-supplied');
  assert.equal(rows[2].evidence, 'text');
});

test('the checked-in coverage doc matches a fresh generation', () => {
  const checkedIn = readFileSync(join(repoRoot, 'docs', 'monid-room-stage-coverage.md'), 'utf8');
  assert.equal(checkedIn, renderCoverageMarkdown(atlas));
  assert.match(checkedIn, /FIELDNOTE-26/);
  assert.match(checkedIn, /\| Authored Backroom blueprints \| 100 \|/);
});
