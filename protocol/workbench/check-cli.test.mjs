import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

test('workbench check CLI runs default suite cleanly', () => {
  const out = runCheck([]);
  assert.match(out, /pass \d+/);
  assert.match(out, /fail 0/);
});
