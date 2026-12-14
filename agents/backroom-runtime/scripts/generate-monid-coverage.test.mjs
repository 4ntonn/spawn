import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { contributionForStage, coverageSummary, effectsForEvidence, loadAtlas, renderCoverageMarkdown } from './generate-monid-coverage.mjs';

const script = fileURLToPath(new URL('./generate-monid-coverage.mjs', import.meta.url));
const atlas = fileURLToPath(new URL('../../../backrooms/catalogue/bull-atlas.v1.json', import.meta.url));
const doc = fileURLToPath(new URL('../../../docs/monid-room-stage-coverage.md', import.meta.url));

// The generator writes to a path relative to its own location, so run it
// from an isolated copy of the layout: a test run must never rewrite the
// tracked doc or overwrite an existing change to it.
function isolatedCopy(t) {
  const root = mkdtempSync(join(tmpdir(), 'monid-coverage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const isolatedScript = join(root, 'agents', 'backroom-runtime', 'scripts', 'generate-monid-coverage.mjs');
  const isolatedAtlas = join(root, 'backrooms', 'catalogue', 'bull-atlas.v1.json');
  mkdirSync(dirname(isolatedScript), { recursive: true });
  mkdirSync(dirname(isolatedAtlas), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  copyFileSync(script, isolatedScript);
  copyFileSync(atlas, isolatedAtlas);
  return { script: isolatedScript, output: join(root, 'docs', 'monid-room-stage-coverage.md') };
}

test('preloading the generator does not suppress the intended CLI invocation', (t) => {
  const { script: isolated, output } = isolatedCopy(t);
  const originalBefore = readFileSync(doc, 'utf8');
  const expected = renderCoverageMarkdown(loadAtlas(atlas));

  const direct = spawnSync(process.execPath, [isolated], { encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /^wrote .*monid-room-stage-coverage\.md \(\d+ rooms, \d+ stages\)\n$/);
  assert.equal(readFileSync(output, 'utf8'), expected);

  rmSync(output);
  const preloaded = spawnSync(process.execPath, ['--import', isolated, isolated], { encoding: 'utf8' });
  assert.equal(preloaded.status, 0, preloaded.stderr);
  assert.equal(preloaded.stdout, direct.stdout);
  assert.equal(readFileSync(output, 'utf8'), expected);

  // A --entry-url entry arrives as a file: URL; preloaded that way the
  // generator must still write, not exit 0 silently.
  rmSync(output);
  const entryUrl = spawnSync(
    process.execPath,
    ['--import', isolated, '--entry-url', pathToFileURL(isolated).href],
    { encoding: 'utf8' },
  );
  assert.equal(entryUrl.status, 0, entryUrl.stderr);
  assert.equal(entryUrl.stdout, direct.stdout);
  assert.equal(readFileSync(output, 'utf8'), expected);

  assert.equal(readFileSync(doc, 'utf8'), originalBefore);
});

test('unknown evidence kinds and contributors fail instead of being silently reclassified', () => {
  assert.throws(() => effectsForEvidence('vidio'), /unknown evidence kind: vidio/);
  assert.throws(() => contributionForStage({ contributor: 'humna' }), /unknown contributor: humna/);
  assert.equal(contributionForStage({ contributor: 'human' }), 'human-supplied');
  assert.equal(contributionForStage({ contributor: 'agent' }), 'required');
  // A typo outside the sample room must also fail generation.
  const mutated = loadAtlas(atlas);
  mutated.rooms[1].stages[0].evidence = 'vidio';
  assert.throws(() => renderCoverageMarkdown(mutated), /unknown evidence kind: vidio/);
});

test('importing the generator from an inline caller does not regenerate the coverage doc', () => {
  const before = readFileSync(doc, 'utf8');
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href);",
    script], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  assert.equal(imported.stderr, '');
  assert.equal(readFileSync(doc, 'utf8'), before);
});

test('a self or unknown exchange target is not a directed peer exchange', () => {
  const self = loadAtlas(atlas);
  self.rooms[1].exchanges.push({ target: self.rooms[1].id, request: 'fixture' });
  assert.throws(() => renderCoverageMarkdown(self), /exchanges with itself, not a peer/);

  const unknown = loadAtlas(atlas);
  unknown.rooms[1].exchanges.push({ target: 'NOPE-99', request: 'fixture' });
  assert.throws(() => renderCoverageMarkdown(unknown), /unknown exchange target: NOPE-99/);

  const native = loadAtlas(atlas);
  const before = coverageSummary(native).exchanges;
  native.rooms[1].exchanges.push({ target: native.native_targets[0].id, request: 'fixture' });
  assert.equal(coverageSummary(native).exchanges, before + 1);
  assert.match(renderCoverageMarkdown(native), /Directed peer exchanges/);
});
