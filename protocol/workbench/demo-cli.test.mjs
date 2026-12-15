import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runDemo as executeDemo } from './demo.mjs';

const script = fileURLToPath(new URL('./demo.mjs', import.meta.url));

function runDemo(args) {
  return execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('workbench demo CLI rejects unknown or duplicate flags before creating temp dirs', () => {
  for (const bad of [['--unknown'], ['--keep', '--keep'], ['--keep', '--extra']]) {
    assert.throws(
      () => runDemo(bad),
      err => typeof err?.stderr === 'string' && err.stderr.includes('Usage: node protocol/workbench/demo.mjs [--keep]'),
    );
  }
});

test('workbench demo CLI runs default mode cleanly and supports --keep', () => {
  const defaultOut = JSON.parse(runDemo([]));
  assert.equal(defaultOut.profile, 'local-synthetic-only');
  assert.equal(defaultOut.retainedDirectory, null);

  const keptOut = JSON.parse(runDemo(['--keep']));
  assert.equal(typeof keptOut.retainedDirectory, 'string');
  assert.equal(existsSync(keptOut.retainedDirectory), true);
  rmSync(keptOut.retainedDirectory, { recursive: true, force: true });
});

test('workbench demo cleans up work directory on initialization failure even under --keep', () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'spawn-demo-fail-test-'));
  try {
    assert.throws(
      () =>
        executeDemo({
          keep: true,
          tmpBase,
          openWorkbench: () => {
            throw new Error('simulated init failure');
          },
          log: () => {},
        }),
      /simulated init failure/,
    );
    assert.deepEqual(readdirSync(tmpBase), []);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed. The entry
// check compared a real path with a link path, so a checkout reached through a directory
// alias, a file link or /proc/self/cwd skipped the demo and its usage check and exited 0.
test('workbench demo CLI behaves the same through a directory alias, a file link and /proc/self/cwd', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'spawn-demo-cli-link-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const here = fileURLToPath(new URL('./', import.meta.url));
  const directory = join(home, 'linked-workbench');
  symlinkSync(here, directory, 'dir');
  const link = join(home, 'linked-demo.mjs');
  symlinkSync(script, link);
  const aliases = [join(directory, 'demo.mjs'), link];
  if (existsSync('/proc/self/cwd')) aliases.push(join('/proc/self/cwd', 'demo.mjs'));
  const run = (entry, args) => spawnSync(process.execPath, [entry, ...args], { cwd: here, encoding: 'utf8' });
  for (const entry of aliases) {
    const ok = run(entry, []);
    assert.equal(ok.status, 0, `${entry}: ${ok.stderr}`);
    assert.equal(JSON.parse(ok.stdout).profile, 'local-synthetic-only', `${entry} printed no demo summary`);
    const bad = run(entry, ['--unknown']);
    assert.notEqual(bad.status, 0, `${entry} accepted an unknown flag`);
    assert.ok(bad.stderr.includes('Usage: node protocol/workbench/demo.mjs [--keep]'), `${entry} printed no usage error`);
  }
});

test('importing the workbench demo for runDemo never runs its CLI body', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'spawn-demo-import-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const link = join(home, 'entry.mjs');
  symlinkSync(script, link);
  const code = 'const { runDemo } = await import(process.argv[1]); console.log(typeof runDemo)';
  // argv[1] names the module itself (direct path and an existing link), then the caller's own flag.
  for (const entry of [script, link]) {
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', code, entry, '--inspect-exports'], { encoding: 'utf8' });
    assert.equal(imported.status, 0, `${entry}: ${imported.stderr}`);
    assert.equal(imported.stdout.trim(), 'function', `${entry} ran the demo while imported`);
  }
  const stray = spawnSync(process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(script).href)})`, join(home, 'missing.mjs')],
    { encoding: 'utf8' });
  assert.equal(stray.status, 0, stray.stderr);
  assert.equal(stray.stdout, '');
});

// A preloaded module keeps import.meta.main === false when Node then runs it as the entry
// point, so false must fall through to the realpath comparison instead of suppressing the
// demo; an inline caller is still refused (see the import test above).
test('a preloaded demo still runs when Node then starts it as the entry point', () => {
  const direct = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(JSON.parse(direct.stdout).profile, 'local-synthetic-only');

  const preloaded = spawnSync(process.execPath, ['--import', script, script], { encoding: 'utf8' });
  assert.equal(preloaded.status, 0, preloaded.stderr);
  assert.equal(JSON.parse(preloaded.stdout).profile, 'local-synthetic-only');
  assert.equal(JSON.parse(preloaded.stdout).retainedDirectory, null);

  // A --entry-url entry arrives as a file: URL; preloaded that way the demo
  // must still print its summary, not exit 0 silently.
  const entryUrl = spawnSync(
    process.execPath,
    ['--import', script, '--entry-url', pathToFileURL(script).href],
    { encoding: 'utf8' },
  );
  assert.equal(entryUrl.status, 0, entryUrl.stderr);
  assert.equal(JSON.parse(entryUrl.stdout).profile, 'local-synthetic-only');
});

// A suffixed --entry-url is a distinct module identity from a plain preload:
// the preload instance must not also run the demo, so exactly one JSON
// summary is printed (the same rule the shared cli-entry helpers enforce).
test('a suffixed entry-url demo runs exactly once after a plain preload', () => {
  const url = pathToFileURL(script).href;
  for (const [preload, entry] of [
    [script, url + '?v=2'], [script, url + '#v2'], [url + '?v=1', url + '?v=2'],
  ]) {
    const result = spawnSync(process.execPath, ['--import', preload, '--entry-url', entry], { encoding: 'utf8' });
    assert.equal(result.status, 0, entry + ': ' + result.stderr);
    assert.equal(JSON.parse(result.stdout).profile, 'local-synthetic-only', entry + ' did not print exactly one summary');
  }
});
