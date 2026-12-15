import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const command = fileURLToPath(new URL('./atlas-coverage.mjs', import.meta.url));
const snapshot = JSON.parse(readFileSync(new URL('../../backrooms/catalogue/bull-atlas.v1.json', import.meta.url), 'utf8'));
const run = (entry, ...args) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });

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

test('projection rejects duplicate room, stage and native-target ids and unknown exchange targets', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-ids-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const importer = join(home, 'importer.mjs');
  const room = (overrides = {}) => ({
    id: 'room-1', residents: [{ id: 'resident-1', kind: 'agent' }],
    brief: 'brief', output: 'output', acceptance: 'acceptance',
    workflow: [{ id: 'stage-1', roleId: 'resident-1' }], exchanges: [],
    ...overrides,
  });
  const cases = [
    [[room(), room()], [], /Duplicate room room-1/],
    [[room({ workflow: [{ id: 'stage-1', roleId: 'resident-1' }, { id: 'stage-1', roleId: 'resident-1' }] })], [], /Duplicate stage stage-1/],
    [[room()], [['target-1', 'room-1'], ['target-1', 'room-1']], /Duplicate native target target-1/],
    [[room()], [['room-1', 'room-1']], /Duplicate native target room-1/],
    [[room({ exchanges: [{ target: 'nowhere', description: 'hi' }] })], [], /Unknown exchange target nowhere/],
    [[room({ exchanges: [{ target: 'target-1', description: 'hi' }, { target: 'target-1', description: 'again' }] })],
      [['target-1', 'native-1']], /Duplicate exchange target target-1/],
    // The coverage schema refuses a room exchanging with itself (a peer
    // direction no peer can receipt); the projection must refuse it here
    // instead of emitting an atlas assessBullRoomCoverage then rejects.
    [[room({ exchanges: [{ target: 'room-1', description: 'hi' }] })], [],
      /Exchange target is the room itself room-1/],
  ];
  for (const [rooms, targets, pattern] of cases) {
    writeFileSync(importer,
      `const { projectBullCatalogue } = await import(${JSON.stringify(new URL('./atlas-coverage.mjs', import.meta.url).href)});\n` +
      `projectBullCatalogue(${JSON.stringify(rooms)}, ${JSON.stringify(targets)});\n`);
    const result = run(importer);
    assert.equal(result.status, 1, pattern.source);
    assert.match(result.stderr, pattern);
  }
});

test('projection rejects an empty catalogue and a room with no stages', t => {
  // The coverage schema requires rooms.min(1) and stages.min(1), so an
  // empty projection is an atlas assessBullRoomCoverage then rejects
  // with a generic catalogue error instead of naming the empty input.
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-empty-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const importer = join(home, 'importer.mjs');
  const room = {
    id: 'room-1', residents: [{ id: 'resident-1', kind: 'agent' }],
    brief: 'brief', output: 'output', acceptance: 'acceptance',
    workflow: [], exchanges: [],
  };
  for (const [rooms, pattern] of [
    [[], /at least one room/],
    [[room], /at least one stage in room room-1/],
  ]) {
    writeFileSync(importer,
      `const { projectBullCatalogue } = await import(${JSON.stringify(new URL('./atlas-coverage.mjs', import.meta.url).href)});\n` +
      `projectBullCatalogue(${JSON.stringify(rooms)}, []);\n`);
    const result = run(importer);
    assert.equal(result.status, 1, pattern.source);
    assert.match(result.stderr, pattern);
  }
});

test('projection keeps native targets from a one-shot iterable', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-oneshot-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const importer = join(home, 'importer.mjs');
  const room = {
    id: 'room-1', residents: [{ id: 'resident-1', kind: 'agent' }],
    brief: 'brief', output: 'output', acceptance: 'acceptance',
    workflow: [{ id: 'stage-1', roleId: 'resident-1' }],
    exchanges: [{ target: 'target-1', description: 'hi' }],
  };
  writeFileSync(importer,
    `const { projectBullCatalogue } = await import(${JSON.stringify(new URL('./atlas-coverage.mjs', import.meta.url).href)});\n` +
    `function* targets() { yield ['target-1', 'room-1']; yield ['target-2', 'room-1']; }\n` +
    `process.stdout.write(JSON.stringify(projectBullCatalogue([${JSON.stringify(room)}], targets()).native_targets));\n`);
  const result = run(importer);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    { id: 'target-1', room_id: 'room-1' },
    { id: 'target-2', room_id: 'room-1' },
  ]);
});

test('projection refuses a native target that is not an [id, room_id] pair', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-target-pair-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const importer = join(home, 'importer.mjs');
  const room = {
    id: 'room-1', residents: [{ id: 'resident-1', kind: 'agent' }],
    brief: 'brief', output: 'output', acceptance: 'acceptance',
    workflow: [{ id: 'stage-1', roleId: 'resident-1' }], exchanges: [],
  };
  // A bare string destructures into its first two characters, so
  // 'target-2' used to project as { id: 't', room_id: 'a' } and pass
  // the coverage schema instead of naming the authoring mistake.
  for (const targets of [['target-2'], [['target-2']], [['target-2', 'room-1', 'extra']]]) {
    writeFileSync(importer,
      `const { projectBullCatalogue } = await import(${JSON.stringify(new URL('./atlas-coverage.mjs', import.meta.url).href)});\n` +
      `projectBullCatalogue([${JSON.stringify(room)}], ${JSON.stringify(targets)});\n`);
    const result = run(importer);
    assert.equal(result.status, 1, JSON.stringify(targets));
    assert.match(result.stderr, /Native target must be an \[id, room_id\] pair/);
  }
});

test('projection keeps rooms from a one-shot iterable', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-oneshot-rooms-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const importer = join(home, 'importer.mjs');
  const room = {
    id: 'room-1', residents: [{ id: 'resident-1', kind: 'agent' }],
    brief: 'brief', output: 'output', acceptance: 'acceptance',
    workflow: [{ id: 'stage-1', roleId: 'resident-1' }],
    exchanges: [],
  };
  writeFileSync(importer,
    `const { projectBullCatalogue } = await import(${JSON.stringify(new URL('./atlas-coverage.mjs', import.meta.url).href)});\n` +
    `function* rooms() { yield ${JSON.stringify(room)}; }\n` +
    `process.stdout.write(JSON.stringify(projectBullCatalogue(rooms(), []).rooms.map(room => room.id)));\n`);
  const result = run(importer);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['room-1']);
});

test('export refuses to overwrite its input catalogue', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-overwrite-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const input = join(home, 'catalog.ts');
  const source = 'export const discoveryRooms = [];\nexport const nativeExchangeTargets = [];\n';
  writeFileSync(input, source);
  const alias = join(home, 'alias.ts');
  symlinkSync(input, alias);
  const hardLink = join(home, 'hard-link.ts');
  linkSync(input, hardLink);
  for (const output of [input, alias, hardLink]) {
    const result = run(command, '--export', input, output);
    assert.equal(result.status, 1, output);
    assert.match(result.stderr, /must not overwrite the input catalogue/);
    assert.equal(readFileSync(input, 'utf8'), source);
  }
});

test('export refuses to overwrite the exporter sources', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-atlas-source-overwrite-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const input = join(home, 'catalog.ts');
  // One valid room, so the export reaches the write: an empty catalogue is
  // refused by the coverage assessment before any output is written.
  const room = {
    id: 'room-1', brief: 'brief', output: 'output', acceptance: 'acceptance',
    workflow: [{ id: 'stage-1', roleId: 'resident-1' }], exchanges: [],
    residents: [{ id: 'resident-1', kind: 'agent' }],
  };
  writeFileSync(input,
    `export const discoveryRooms = [${JSON.stringify(room)}];\n` +
    'export const nativeExchangeTargets = [];\n');
  const alias = join(home, 'alias.mjs');
  symlinkSync(command, alias);
  const plan = fileURLToPath(new URL('./plan.mjs', import.meta.url));
  for (const output of [command, alias, plan]) {
    const before = readFileSync(output, 'utf8');
    const result = run(command, '--export', input, output);
    assert.equal(result.status, 1, output);
    assert.match(result.stderr, /must not overwrite a source file/);
    assert.equal(readFileSync(output, 'utf8'), before);
  }
});


test('self-preloading the atlas still prints one register and an inline import prints none', () => {
  const target = new URL('./atlas-coverage.mjs', import.meta.url);
  const direct = run(command);
  const preloaded = spawnSync(process.execPath, ['--import', target.href, command], { encoding: 'utf8' });
  assert.equal(preloaded.status, 0, preloaded.stderr);
  assert.equal(preloaded.stdout, direct.stdout);
  assert.ok(JSON.parse(preloaded.stdout).rooms.length > 0);
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(target.href)}); process.stdout.write(typeof m.projectBullCatalogue);`, command], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, 'function');
});
