import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed. The entry
// check compared the two, so a checkout reached through a directory alias or a file link
// skipped generation, wrote nothing and still exited 0. The script runs from a copy in a
// temporary tree so the checked-in doc is never rewritten by this test.
test('the generator writes the doc through a direct path, a directory alias and a file link, and never on import', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'spawn-monid-coverage-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'repo');
  const scripts = join(root, 'agents', 'backroom-runtime', 'scripts');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(join(root, 'backrooms', 'catalogue'), { recursive: true });
  mkdirSync(join(root, 'docs'));
  const script = join(scripts, 'generate-monid-coverage.mjs');
  copyFileSync(join(repoRoot, 'agents', 'backroom-runtime', 'scripts', 'generate-monid-coverage.mjs'), script);
  copyFileSync(join(repoRoot, 'backrooms', 'catalogue', 'bull-atlas.v1.json'), join(root, 'backrooms', 'catalogue', 'bull-atlas.v1.json'));
  symlinkSync(root, join(home, 'alias'), 'dir');
  const link = join(home, 'link.mjs');
  symlinkSync(script, link);
  const doc = join(root, 'docs', 'monid-room-stage-coverage.md');
  const expected = renderCoverageMarkdown(atlas);
  for (const entry of [script, join(home, 'alias', 'agents', 'backroom-runtime', 'scripts', 'generate-monid-coverage.mjs'), link]) {
    rmSync(doc, { force: true });
    const run = spawnSync(process.execPath, [entry], { encoding: 'utf8' });
    assert.equal(run.status, 0, `${entry}: ${run.stderr}`);
    assert.ok(existsSync(doc), `${entry} wrote no coverage doc`);
    assert.equal(readFileSync(doc, 'utf8'), expected);
  }
  rmSync(doc, { force: true });
  for (const entry of [script, link]) {
    const imported = spawnSync(process.execPath,
      ['--input-type=module', '-e', "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href)", entry], { encoding: 'utf8' });
    assert.equal(imported.status, 0, `${entry}: ${imported.stderr}`);
    assert.equal(existsSync(doc), false, `importing ${entry} wrote the doc`);
  }
});
