import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./generate-monid-coverage.mjs', import.meta.url));
const doc = fileURLToPath(new URL('../../../docs/monid-room-stage-coverage.md', import.meta.url));

test('preloading the generator does not suppress the intended CLI invocation', () => {
  const direct = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /^wrote .*monid-room-stage-coverage\.md \(\d+ rooms, \d+ stages\)\n$/);

  const preloaded = spawnSync(process.execPath, ['--import', script, script], { encoding: 'utf8' });
  assert.equal(preloaded.status, 0, preloaded.stderr);
  assert.equal(preloaded.stdout, direct.stdout);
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
