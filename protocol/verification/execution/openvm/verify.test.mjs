import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readHandoff } from '../handoff.mjs';
import { verifyOpenVmDelivery } from './verify.mjs';

const file = s => fileURLToPath(new URL(s, import.meta.url));
const args = [file('../fixtures/delivery.json'), 'stage-01', file('../fixtures/input.txt'),
  file('../fixtures/count.le32'), file('fixtures/count-lf.app.proof'),
  process.env.SPAWN_OPENVM_VERIFIER || file('verifier/target/debug/spawn-openvm-count-lf-verifier')];
const scratch = mkdtempSync(join(tmpdir(), 'openvm-count-lf-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
function substitute(index, replacement) {
  const changed = [...args];
  changed[index] = replacement;
  return verifyOpenVmDelivery(...changed);
}

test('detached app proof verifies from the original research delivery and its selected bytes', async () => {
  const result = await verifyOpenVmDelivery(...args);
  assert.equal(result.stage, 'stage-01');
  assert.equal(result.profile, 'spawn.execution.count-lf.openvm-2.1.0-app.v1');
  assert.equal(result.receipt_sha256, 'sha256:ce5fe478224b48c2d997a0cfc8ad168fb1897434fde8179b7f9bc5ee21a516ed');
  assert.equal(result.verdict, 'execution_verified');
});
test('stage replay and a source change with the same LF count fail cryptographic public-value verification', async () => {
  await assert.rejects(substitute(1, 'stage-02'), /unexpected public values/);
  const input = join(scratch, 'input');
  writeFileSync(input, Buffer.concat([readFileSync(args[2]), Buffer.from('x')]));
  await assert.rejects(substitute(2, input), /unexpected public values/);
});
test('changed proposed count fails original candidate selection', async () => {
  const wrong = join(scratch, 'count');
  writeFileSync(wrong, Buffer.from([3, 0, 0, 0]));
  await assert.rejects(substitute(3, wrong), /candidate bytes mismatch/);
});
test('truncated native proof and an alternate local verifier fail closed', async () => {
  const proof = join(scratch, 'truncated');
  writeFileSync(proof, readFileSync(args[4]).subarray(0, 512));
  await assert.rejects(substitute(4, proof), /proof verification failed/);
  await assert.rejects(substitute(5, '/bin/true'), /unapproved local verifier/);
});
test('native verifier checks executable, key and the count encoded in the authenticated statement', async () => {
  const policy = JSON.parse(readFileSync(file('profile.json'), 'utf8'));
  const { expectedJournal } = await readHandoff(...args.slice(0, 4));
  const original = [file('fixtures/app.vk'), policy.verifyingKeySha256, policy.exeCommit, expectedJournal.toString('hex')];
  const changed = Buffer.from(expectedJournal);
  changed.writeUInt32LE(3, 64);
  for (const [i, value, reason] of [[1, '0'.repeat(64), 'unexpected verification key'],
    [2, '0'.repeat(64), 'unexpected executable'], [3, changed.toString('hex'), 'unexpected public values']]) {
    const values = [...original];
    values[i] = value;
    const result = spawnSync(args[5], values, { input: readFileSync(args[4]), timeout: 60000, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(reason));
  }
});
