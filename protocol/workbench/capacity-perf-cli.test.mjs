import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./capacity-perf.mjs', import.meta.url));

function runCli(args) {
  return execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('capacity-perf CLI rejects --competing with fewer or more than 3 integers', () => {
  for (const bad of ['4,2', '4,2,1,9', '4']) {
    assert.throws(
      () => runCli(['--competing', bad]),
      err => typeof err?.stderr === 'string' && err.stderr.includes('Usage: node protocol/workbench/capacity-perf.mjs'),
    );
  }
});

test('capacity-perf CLI rejects non-safe integer arguments with usage error', () => {
  assert.throws(
    () => runCli(['--samples', '99999999999999999999']),
    err => typeof err?.stderr === 'string' && err.stderr.includes('Usage: node protocol/workbench/capacity-perf.mjs'),
  );
});

test('capacity-perf CLI runs with valid minimal arguments and emits passing JSON report', () => {
  const out = runCli([
    '--samples', '1',
    '--capacity', '2',
    '--histories', '0',
    '--research-rows', '0',
    '--competing', '2,1,1',
    '--json',
  ]);
  const report = JSON.parse(out);
  assert.deepEqual(report.manifest.competing, { a: 2, b: 1, c: 1 });
  for (const ok of Object.values(report.checks)) assert.equal(ok, true);
});

test('capacity-perf CLI rejects a repeated flag instead of silently overriding it', () => {
  for (const args of [
    ['--samples', '1', '--samples', '2'],
    ['--json', '--json'],
    ['--histories', '0', '--histories', '1'],
    ['--capacity', '2', '--capacity', '3'],
    ['--research-rows', '0', '--research-rows', '1'],
    ['--competing', '2,1,1', '--competing', '3,1,1'],
  ]) {
    assert.throws(
      () => runCli(args),
      err => typeof err?.stderr === 'string' && err.stderr.includes('Usage: node protocol/workbench/capacity-perf.mjs'),
      args.join(' '),
    );
  }
});
