import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { PROFILE as RISC_ZERO_PROFILE } from './handoff.mjs';
import { OPENVM_PROFILE, verifyDelivery } from './verify.mjs';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const expected = [path('./fixtures/delivery.json'), 'stage-01', path('./fixtures/input.txt'), path('./fixtures/count.le32')];

test('rejects an unsupported receiver profile before using any supplied evidence', async () => {
  await assert.rejects(() => verifyDelivery('automatic', ...expected, 'missing', '/bin/true'), /unsupported execution proof profile/);
});

test('both native engines verify the same original work through the public dispatch path', async () => {
  const riscVerifier = process.env.SPAWN_RECEIPT_VERIFIER;
  const openVerifier = process.env.SPAWN_OPENVM_VERIFIER;
  assert.ok(riscVerifier && openVerifier, 'set SPAWN_RECEIPT_VERIFIER and SPAWN_OPENVM_VERIFIER to the qualified local builds');
  const riscProof = path('./fixtures/count-lf.receipt');
  const openProof = path('./openvm/fixtures/count-lf.app.proof');
  const risc = await verifyDelivery(RISC_ZERO_PROFILE, ...expected, riscProof, riscVerifier);
  const open = await verifyDelivery(OPENVM_PROFILE, ...expected, openProof, openVerifier);
  for (const field of ['envelope_sha256', 'rule', 'stage', 'verdict']) assert.equal(risc[field], open[field]);
  assert.equal(risc.profile, RISC_ZERO_PROFILE);
  assert.equal(open.profile, OPENVM_PROFILE);
  assert.notEqual(risc.receipt_sha256, open.receipt_sha256);
  await assert.rejects(() => verifyDelivery(RISC_ZERO_PROFILE, ...expected, openProof, riscVerifier), /native receipt verification failed/);
  await assert.rejects(() => verifyDelivery(OPENVM_PROFILE, ...expected, riscProof, openVerifier), /OpenVM application proof verification failed/);
});
