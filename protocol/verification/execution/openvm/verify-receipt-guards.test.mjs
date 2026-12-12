import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { verifyOpenVmReceipt } from './verify.mjs';

const tempDir = mkdtempSync(join(tmpdir(), 'openvm-verify-guards-'));
const inertVerifier = join(tempDir, 'inert-verifier');
writeFileSync(inertVerifier, 'not-a-pinned-verifier\n');

test.after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

test('verifyOpenVmReceipt rejects non-Uint8Array, detached ArrayBuffer, and revoked Proxy inputs', () => {
  const original = { envelope_sha256: 'sha256:00', stage: 'stage-01', rule: 'spawn.check.count-lf.v1' };
  const valid = new Uint8Array([1, 2, 3, 4]);

  for (const bad of [null, undefined, 'abcd', [1, 2], new Uint16Array([1, 2])]) {
    assert.throws(
      () => verifyOpenVmReceipt({ original, expectedJournal: bad }, valid, inertVerifier),
      /invalid expectedJournal/,
    );
    assert.throws(
      () => verifyOpenVmReceipt({ original, expectedJournal: valid }, bad, inertVerifier),
      /invalid receipt/,
    );
  }

  const ab1 = new ArrayBuffer(4);
  const detachedJournal = new Uint8Array(ab1);
  ab1.transfer();
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: detachedJournal }, valid, inertVerifier),
    /invalid expectedJournal/,
  );

  const ab2 = new ArrayBuffer(4);
  const detachedReceipt = new Uint8Array(ab2);
  ab2.transfer();
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: valid }, detachedReceipt, inertVerifier),
    /invalid receipt/,
  );

  const crossRealmDetached = vm.runInNewContext('const ab = new ArrayBuffer(4); const u = new Uint8Array(ab); ab.transfer(); u');
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: crossRealmDetached }, valid, inertVerifier),
    /invalid expectedJournal/,
  );

  const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2]), {});
  revoke();
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: revoked }, valid, inertVerifier),
    /invalid expectedJournal/,
  );
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: valid }, revoked, inertVerifier),
    /invalid receipt/,
  );

  const rab = new ArrayBuffer(8, { maxByteLength: 16 });
  const oobResized = new Uint8Array(rab, 0, 4);
  rab.resize(2);
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: oobResized }, valid, inertVerifier),
    /invalid expectedJournal/,
  );
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: valid }, oobResized, inertVerifier),
    /invalid receipt/,
  );
});

test('verifyOpenVmReceipt accepts plain, cross-realm, and valid empty Uint8Array inputs before pinned verifier check', () => {
  const original = { envelope_sha256: 'sha256:00', stage: 'stage-01', rule: 'spawn.check.count-lf.v1' };
  const crossRealmJournal = vm.runInNewContext('new Uint8Array([0xde, 0xad, 0xbe, 0xef])');
  const crossRealmReceipt = vm.runInNewContext('new Uint8Array([0x01, 0x02, 0x03])');
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: crossRealmJournal }, crossRealmReceipt, inertVerifier),
    /unapproved local verifier/,
  );

  for (const validEmpty of [new Uint8Array(0), new Uint8Array(new ArrayBuffer(0, { maxByteLength: 16 }))]) {
    assert.throws(
      () => verifyOpenVmReceipt({ original, expectedJournal: validEmpty }, validEmpty, inertVerifier),
      /unapproved local verifier/,
    );
  }
});

test('verifyOpenVmReceipt refuses an oversized journal or receipt before the pinned verifier check', () => {
  const original = { envelope_sha256: 'sha256:00', stage: 'stage-01', rule: 'spawn.check.count-lf.v1' };
  const valid = new Uint8Array([1, 2, 3, 4]);
  const oversized = new Uint8Array(8 * 1024 * 1024 + 1);
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: oversized }, valid, inertVerifier),
    /invalid expectedJournal/,
  );
  assert.throws(
    () => verifyOpenVmReceipt({ original, expectedJournal: valid }, oversized, inertVerifier),
    /invalid receipt/,
  );
});
