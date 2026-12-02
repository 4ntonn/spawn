import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const BUNDLE_SCRIPT = fileURLToPath(new URL('../../workbench/bundle.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function runBundle(args) {
  try {
    const stdout = execFileSync(process.execPath, [BUNDLE_SCRIPT, ...args], {
      encoding: 'utf8',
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
