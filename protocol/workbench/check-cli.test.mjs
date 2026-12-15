import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check.mjs', import.meta.url));

function runCheck(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('workbench check CLI rejects mutually exclusive --direct and --all flags', () => {
  assert.throws(
    () => runCheck(['--direct', '--all']),
    err => typeof err?.stderr === 'string' && err.stderr.includes('Usage: node protocol/workbench/check.mjs'),
  );
});

test('workbench check CLI rejects duplicate and unknown flags', () => {
  for (const bad of [['--direct', '--direct'], ['--verify-upstream', '--verify-upstream'], ['--unknown']]) {
    assert.throws(
      () => runCheck(bad),
      err => typeof err?.stderr === 'string' && err.stderr.includes('Usage: node protocol/workbench/check.mjs'),
    );
  }
});

test('workbench check CLI refuses a truncated upstream pin inventory', () => {
  // bundle.mjs refuses an inventory that is not exactly 7 (--direct) or 19
  // (--all) pins; --verify-upstream must not silently verify fewer blobs
  // than the documented profile and still exit 0.
  const root = mkdtempSync(join(tmpdir(), 'spawn-workbench-pins-'));
  try {
    mkdirSync(join(root, 'protocol/workbench'), { recursive: true });
    mkdirSync(join(root, 'protocol/spawn-backend/tests'), { recursive: true });
    copyFileSync(script, join(root, 'protocol/workbench/check.mjs'));
    writeFileSync(
      join(root, 'protocol/spawn-backend/tests/offline-workbench.test.mjs'),
      "import test from 'node:test';\ntest('stub', () => {});\n",
    );
    const run = (pins, args) => {
      writeFileSync(join(root, 'protocol/workbench/upstream-pins.json'), JSON.stringify(pins));
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      return execFileSync(process.execPath, [join(root, 'protocol/workbench/check.mjs'), ...args], {
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    };
    const incomplete = err => typeof err?.stderr === 'string' && err.stderr.includes('Incomplete upstream inventory');
    assert.throws(() => run({ files: {}, fullFiles: {} }, ['--verify-upstream']), incomplete);
    assert.throws(() => run({ files: {}, fullFiles: {} }, ['--all', '--verify-upstream']), incomplete);
    const seven = Object.fromEntries(Array.from({ length: 7 }, (_, i) => ['pinned-' + i + '.mjs', '0'.repeat(40)]));
    assert.throws(() => run({ files: seven }, ['--all', '--verify-upstream']), incomplete);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workbench check CLI runs default suite cleanly', () => {
  const out = runCheck([]);
  assert.match(out, /pass \d+/);
  assert.match(out, /fail 0/);
});
