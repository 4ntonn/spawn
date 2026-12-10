import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
