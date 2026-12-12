import assert from 'node:assert/strict';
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

  assert.equal(isCliEntry({ ...meta, main: false }, script, []), false);
  assert.equal(isCliEntry({ ...meta, main: true }, join(home, 'other.mjs'), []), true);
});
