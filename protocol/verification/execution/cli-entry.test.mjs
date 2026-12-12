import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const here = fileURLToPath(new URL('./', import.meta.url));
const count = ['fixtures/delivery.json', 'stage-01', 'fixtures/input.txt', 'fixtures/count.le32'];
const delta = ['delta/fixtures/pass.json', 'delta-w6-collinear', 'delta/fixtures/pass.bin', 'delta/fixtures/pass.le32'];
// Every case runs without a native verifier: direct replay, guest input, a usage error and a failed read.
const cases = [
  ['evaluate.mjs', ['spawn.check.count-lf.v1', ...count], 0],
  ['evaluate.mjs', ['spawn.check.delta-w6-collinear.v1', ...delta], 0],
  ['evaluate.mjs', ['spawn.check.count-lf.v1', 'fixtures/missing.json', ...count.slice(1)], 1],
  ['handoff.mjs', ['input', ...count], 0],
  ['handoff.mjs', [], 1],
  ['delta/verify.mjs', ['input', ...delta], 0],
  ['delta/verify.mjs', [], 1],
  ['verify.mjs', [], 1],
  ['openvm/verify.mjs', [], 1],
];
const run = (entry, args, cwd = here) => spawnSync(process.execPath, [entry, ...args], { cwd });
const outcome = ({ status, stdout, stderr }) => ({ status, stdout, stderr });

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed. The entry
// check compared a real path with a link path, so a bin-style link or a checkout reached
// through a directory alias skipped the CLI body: no verdict, no guest input and no usage
// error, while the process still exited 0.
test('each CLI behaves the same through a directory alias, a file link and /proc/self/cwd as when run directly', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'spawn-execution-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, 'linked-execution');
  symlinkSync(here, directory, 'dir');
  const links = new Map([...new Set(cases.map(([script]) => script))].map(script => {
    const link = join(home, 'linked-' + script.replaceAll('/', '-'));
    symlinkSync(join(here, script), link);
    return [script, link];
  }));
  const aliases = [
    script => join(directory, script),
    script => links.get(script),
    ...(existsSync('/proc/self/cwd') ? [script => join('/proc/self/cwd', script)] : []),
  ];
  for (const [script, args, status] of cases) {
    const direct = run(script, args);
    assert.equal(direct.status, status, `${script} ${args.join(' ')}: ${direct.stderr}`);
    if (status === 0) assert.ok(direct.stdout.length > 0, `${script} printed nothing when run directly`);
    else assert.ok(direct.stderr.length > 0, `${script} reported no error when run directly`);
    for (const [index, alias] of aliases.entries()) {
      const linked = run(alias(script), args);
      assert.deepEqual(outcome(linked), outcome(direct), `${script} ${args.join(' ')} through alias ${index}`);
    }
  }
});

test('importing a CLI module for its exports never runs its CLI body', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'spawn-execution-import-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const script of new Set(cases.map(([script]) => script))) {
    const source = pathToFileURL(join(here, script)).href;
    // `node -e` has no process.argv[1]; a stray argument that names no existing file is not an
    // entry, and neither is one that names the imported file itself: the inline caller is the
    // entry, so importing for exports must not run the CLI body against the caller's arguments.
    for (const extra of [[], [join(home, 'missing.mjs')], [join(here, script)]]) {
      const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(source)})`, ...extra],
        { cwd: home, encoding: 'utf8' });
      assert.equal(imported.status, 0, `${script}${extra.length ? ' with a stray argument' : ''}: ${imported.stderr}`);
      assert.equal(imported.stdout, '', `${script} wrote output while imported`);
      assert.equal(imported.stderr, '', `${script} wrote an error while imported`);
    }
  }
});

// Self-preloading (`node --import <cli> <cli> ...`) evaluates and caches the module with
// import.meta.main === false, so returning that value would suppress the intended invocation:
// no verdict, no guest input and no usage error, while the process still exits 0.
test('preloading a CLI module itself does not suppress its intended invocation', () => {
  for (const [script, args, status] of cases) {
    const direct = run(script, args);
    assert.equal(direct.status, status, `${script} ${args.join(' ')}: ${direct.stderr}`);
    const preloaded = spawnSync(process.execPath, ['--import', join(here, script), script, ...args], { cwd: here });
    assert.deepEqual(outcome(preloaded), outcome(direct), `${script} ${args.join(' ')} when preloaded itself`);
    // A --entry-url entry arrives as a file: URL in argv[1]; preloaded that way the
    // CLI must still run instead of exiting 0 silently (stderr also carries Node's
    // experimental warning, so compare status/stdout and require the direct error).
    const entryUrl = spawnSync(process.execPath,
      ['--import', join(here, script), '--entry-url', pathToFileURL(join(here, script)).href, ...args], { cwd: here });
    assert.equal(entryUrl.status, direct.status, `${script} ${args.join(' ')} via --entry-url: ${entryUrl.stderr}`);
    assert.deepEqual(entryUrl.stdout, direct.stdout, `${script} ${args.join(' ')} via --entry-url`);
    if (direct.stderr.length) assert.ok(entryUrl.stderr.includes(direct.stderr), `${script} via --entry-url: ${entryUrl.stderr}`);
  }
});
