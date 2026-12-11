import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const command = fileURLToPath(new URL('./atlas-coverage.mjs', import.meta.url));
const snapshot = JSON.parse(readFileSync(new URL('../../backrooms/catalogue/bull-atlas.v1.json', import.meta.url), 'utf8'));
const run = (entry, ...args) => spawnSync(process.execPath, ['--experimental-transform-types', entry, ...args], { encoding: 'utf8' });

test('the coverage register prints when the CLI is reached through a symlinked file or directory', t => {
  // Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, as for a
  // bin-style link or a linked worktree, so a lexical entry check skipped the CLI body.
  const direct = run(command);
  assert.equal(direct.status, 0, direct.stderr);
  const register = JSON.parse(direct.stdout);
  assert.equal(register.rooms.length, snapshot.rooms.length);
  assert.ok(register.rooms.every(room => room.status === 'directory_not_checked'));
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-coverage-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const linkedFile = join(home, 'atlas-coverage.mjs');
  symlinkSync(command, linkedFile);
  symlinkSync(dirname(command), join(home, 'linked-examples'), 'dir');
  for (const alias of [linkedFile, join(home, 'linked-examples', 'atlas-coverage.mjs')]) {
    assert.equal(realpathSync(alias), realpathSync(command));
    assert.notEqual(alias, command);
    const linked = run(alias);
    assert.equal(linked.status, 0, linked.stderr);
    assert.deepEqual(JSON.parse(linked.stdout), register);
  }
  const usage = run(linkedFile, '--export', 'only-one-argument');
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage: atlas-coverage\.mjs/);
});

test('projection rejects duplicate residents and unknown stage roles', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-roles-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const importer = join(home, 'importer.mjs');
  const room = residents => ({
    id: 'room-1', residents, brief: 'brief', output: 'output',
    acceptance: 'acceptance',
    workflow: [{ id: 'stage-1', roleId: 'resident-1' }], exchanges: [],
  });
  for (const [residents, pattern] of [
    [[{ id: 'resident-1', kind: 'agent' }, { id: 'resident-1', kind: 'human' }],
      /Duplicate resident resident-1/],
    [[{ id: 'other', kind: 'agent' }], /Unknown resident resident-1/],
  ]) {
    writeFileSync(importer,
      `const { projectBullCatalogue } = await import(${JSON.stringify(new URL('./atlas-coverage.mjs', import.meta.url).href)});\n` +
      `projectBullCatalogue([${JSON.stringify(room(residents))}], []);\n`);
    const result = run(importer);
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
  }
});

test('importing the module for its projection does not run the CLI', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-import-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const importer = join(home, 'importer.mjs');
  writeFileSync(importer, `const { projectBullCatalogue } = await import(${JSON.stringify(new URL('./atlas-coverage.mjs', import.meta.url).href)});\nprocess.stdout.write(typeof projectBullCatalogue);\n`);
  const imported = run(importer);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, 'function');
});

test('importing the module from an inline caller does not print the coverage register', () => {
  const result = run(
    '--input-type=module',
    '-e',
    "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); console.log(typeof m.projectBullCatalogue);",
    command,
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'function\n');
});
