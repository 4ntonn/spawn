import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const BUNDLE_SCRIPT = fileURLToPath(new URL('../../workbench/bundle.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function runBundle(args, env = process.env) {
  try {
    const stdout = execFileSync(process.execPath, [BUNDLE_SCRIPT, ...args], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
    };
  }
}

test('bundle refuses dangling symlink destinations upfront instead of bypassing existsSync', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-bundle-dangling-'));
  try {
    const danglingExternal = join(dir, 'dangling-external');
    symlinkSync(join(dir, 'does-not-exist'), danglingExternal);
    const externalRes = runBundle(['--direct', danglingExternal]);
    assert.notEqual(externalRes.status, 0);
    assert.match(externalRes.stderr, /Output must be a new directory outside the source checkout/);

    const danglingIntoRepo = join(dir, 'dangling-into-repo');
    symlinkSync(join(REPO_ROOT, 'nonexistent-escaped-dir'), danglingIntoRepo);
    const repoRes = runBundle(['--direct', danglingIntoRepo]);
    assert.notEqual(repoRes.status, 0);
    assert.match(repoRes.stderr, /Output must be a new directory outside the source checkout/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bundle refuses missing or non-directory parent paths with a clear preflight error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-bundle-parent-'));
  try {
    const missingParentTarget = join(dir, 'missing-parent', 'out');
    const missingRes = runBundle(['--direct', missingParentTarget]);
    assert.notEqual(missingRes.status, 0);
    assert.match(missingRes.stderr, /Output parent directory must exist outside the source checkout/);

    const fileParent = join(dir, 'not-a-dir');
    writeFileSync(fileParent, 'x');
    const fileRes = runBundle(['--direct', join(fileParent, 'out')]);
    assert.notEqual(fileRes.status, 0);
    assert.match(fileRes.stderr, /Output parent directory must exist outside the source checkout/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bundle continues to refuse destinations inside the source checkout or existing directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-bundle-existing-'));
  try {
    const existingRes = runBundle(['--direct', dir]);
    assert.notEqual(existingRes.status, 0);
    assert.match(existingRes.stderr, /Output must be a new directory outside the source checkout/);

    const insideRepoRes = runBundle(['--direct', join(REPO_ROOT, 'new-inside-checkout-dir')]);
    assert.notEqual(insideRepoRes.status, 0);
    assert.match(insideRepoRes.stderr, /Output must be a new directory outside the source checkout/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bundle writes the same SHA256SUMS.json bytes under any host locale', () => {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-bundle-locale-'));
  try {
    const sums = [];
    // Czech collation sorts "ch" after "h", Danish sorts "aa" after "z".
    for (const locale of ['C', 'en_US.UTF-8', 'cs_CZ.UTF-8', 'da_DK.UTF-8']) {
      const out = join(dir, locale);
      const res = runBundle(['--direct', out], { ...process.env, LC_ALL: locale, LANG: locale });
      assert.equal(res.status, 0, res.stderr);
      sums.push(readFileSync(join(out, 'SHA256SUMS.json'), 'utf8'));
    }
    for (const text of sums.slice(1)) assert.equal(text, sums[0]);
    const paths = Object.keys(JSON.parse(sums[0]));
    assert.ok(paths.includes('protocol/workbench/check.mjs') && paths.includes('README.md'));
    // Ordinal (UTF-16 code unit) order, the order canonical JSON keys use elsewhere in the checkout.
    assert.deepEqual(paths, [...paths].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
