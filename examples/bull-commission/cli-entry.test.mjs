import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { isCliEntry } from './cli-entry.mjs';

// Node 24.0 and 24.1 have no import.meta.main. The CI Node has it, so this test passes a
// meta object without `main` to run the same fallback those releases use.
test('without import.meta.main the entry check follows argv[1] through links and skips eval callers', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-cli-entry-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  symlinkSync(home, join(home, 'alias'), 'dir');
  writeFileSync(join(home, 'other.mjs'), '');
  const script = join(home, 'cli.mjs');
  writeFileSync(script, '');
  symlinkSync(script, join(home, 'link.mjs'));
  const meta = { url: pathToFileURL(script).href };

  for (const entry of [script, join(home, 'alias', 'cli.mjs'), join(home, 'link.mjs')]) {
    assert.equal(isCliEntry(meta, entry, []), true, entry);
  }
  assert.equal(isCliEntry(meta, join(home, 'other.mjs'), []), false);
  assert.equal(isCliEntry(meta, join(home, 'missing.mjs'), []), false);
  assert.equal(isCliEntry(meta, undefined, []), false);
  for (const flag of ['-e', '-p', '--eval', '--print=1']) assert.equal(isCliEntry(meta, script, [flag]), false, flag);

  // A preloaded module keeps main: false when Node then runs it as the entry
  // point, so false must fall through to the argv[1] comparison instead of
  // suppressing the command; an inline caller is still refused.
  assert.equal(isCliEntry({ ...meta, main: false }, script, []), true);
  assert.equal(isCliEntry({ ...meta, main: false }, pathToFileURL(script).href, []), true);
  assert.equal(isCliEntry({ ...meta, main: false }, pathToFileURL(join(home, 'other.mjs')).href, []), false);
  assert.equal(isCliEntry({ ...meta, main: false }, join(home, 'other.mjs'), []), false);
  assert.equal(isCliEntry({ ...meta, main: false }, script, ['-e']), false);
  assert.equal(isCliEntry({ ...meta, main: true }, join(home, 'other.mjs'), []), true);
});

test('a preloaded command still runs when Node then starts it as the entry point', t => {
  const home = mkdtempSync(join(tmpdir(), 'bull-cli-entry-preload-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const helper = new URL('./cli-entry.mjs', import.meta.url).href;
  const script = join(home, 'cli.mjs');
  writeFileSync(script, `import { isCliEntry } from ${JSON.stringify(helper)};\nif (isCliEntry(import.meta)) console.log('RAN');\n`);

  const direct = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, 'RAN\n');

  const preloaded = spawnSync(process.execPath, ['--import', script, script], { encoding: 'utf8' });
  assert.equal(preloaded.status, 0, preloaded.stderr);
  assert.equal(preloaded.stdout, 'RAN\n');

  const entryUrl = spawnSync(process.execPath,
    ['--import', script, '--entry-url', pathToFileURL(script).href], { encoding: 'utf8' });
  assert.equal(entryUrl.status, 0, entryUrl.stderr);
  assert.equal(entryUrl.stdout, 'RAN\n');

  const inline = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import { pathToFileURL } from \'node:url\'; await import(pathToFileURL(process.argv[1]).href);',
    script], { encoding: 'utf8' });
  assert.equal(inline.status, 0, inline.stderr);
  assert.equal(inline.stdout, '');
});
