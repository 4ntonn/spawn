import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../../../spawn-backend/src/core/research-exchange.mjs';
import { DELTA_RISC_ZERO_PROFILE, prepareDelta, readDeltaFiles, STAGE, verifyDeltaRiscZeroBytes } from './verify.mjs';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const tagged = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
function fixture(name) {
  const base = './fixtures/' + name;
  return { ...readDeltaFiles(path(base + '.json'), STAGE, path(base + '.bin'), path(base + '.le32')),
    receipt: readFileSync(path(base + '.receipt')), localVerifier: process.env.SPAWN_RECEIPT_VERIFIER };
}

test('checks the selected candidate bytes, mission, statement, rule and output shape', async () => {
  const { delivery, input, artifact } = fixture('pass');
  const changed = mutate => {
    const other = structuredClone(delivery);
    mutate(other.payload.candidate);
    other.payload_sha256 = tagged(canonicalJson(other.payload));
    return other;
  };
  for (const [mutate, reason] of [
    [c => { c.statement_sha256 = tagged('other claim'); }, /statement/],
    [c => { c.checker_policy_sha256 = tagged('other policy'); }, /rule/],
    [c => { c.source.manifest_sha256 = tagged('other mission'); }, /mission/],
    [c => { c.source.sha256 = tagged('other input'); }, /candidate bytes/],
  ]) {
    await assert.rejects(prepareDelta(changed(mutate), STAGE, input, artifact), reason);
  }
  await assert.rejects(prepareDelta(delivery, 'another-stage', input, artifact), /stage/);
  await assert.rejects(prepareDelta(delivery, STAGE, input, Buffer.from([2,0,0,0])), /result/);
  await assert.rejects(prepareDelta(delivery, STAGE, Buffer.alloc(106), artifact), /candidate bytes/);
});

test('checks genuine RISC Zero proofs for positive, negative and four-signature certificates', async () => {
  assert.ok(process.env.SPAWN_RECEIPT_VERIFIER, 'set SPAWN_RECEIPT_VERIFIER to the qualified local build');
  for (const name of ['pass', 'reject', 'quad']) {
    const f = fixture(name);
    const result = await verifyDeltaRiscZeroBytes(f);
    assert.equal(result.profile, DELTA_RISC_ZERO_PROFILE);
    assert.equal(result.check_outcome, name === 'reject' ? 'reject' : 'pass');
    assert.equal(result.input_sha256, tagged(f.input));
    assert.equal(result.artifact_sha256, tagged(f.artifact));
    assert.equal(result.verdict, 'execution_verified');
  }
});

test('independent verification rejects replay across assignment, revision, claimed outcome or native program', async () => {
  const a = fixture('pass');
  const b = fixture('reject');
  const otherAssignment = structuredClone(a.delivery);
  otherAssignment.assignment.assignment_id = 'different-assignment';
  const edits = [
    { ...a, delivery: otherAssignment },
    { ...a, artifact: b.artifact },
    { ...b, receipt: a.receipt },
    { ...a, receipt: readFileSync(path('../fixtures/count-lf.receipt')) },
    { ...a, receipt: a.receipt.subarray(1) },
  ];
  for (const f of edits) {
    await assert.rejects(verifyDeltaRiscZeroBytes(f), /verification failed/);
  }
  await assert.rejects(verifyDeltaRiscZeroBytes({ ...a, localVerifier: '/bin/true' }), /unapproved local verifier/);
});

test('async verification uses one snapshot of the original input, result and receipt', async () => {
  const f = fixture('pass');
  const expected = tagged(f.receipt);
  const verification = verifyDeltaRiscZeroBytes(f);
  f.input.fill(0);
  f.artifact.fill(0);
  f.receipt.fill(0);
  const result = await verification;
  assert.equal(result.receipt_sha256, expected);
  assert.equal(result.check_outcome, 'pass');
});
