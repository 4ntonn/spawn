import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { canonicalJson } from '../../spawn-backend/src/core/research-exchange.mjs';
import { run } from './handoff.mjs';

const root = fileURLToPath(new URL('./fixtures/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'spawn-receipt-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const verifier = process.env.SPAWN_RECEIPT_VERIFIER;
assert.ok(verifier, 'set SPAWN_RECEIPT_VERIFIER to the separately built verifier');
const args = ['verify', join(root,'delivery.json'), 'stage-01', join(root,'input.txt'),
  join(root,'count.le32'), join(root,'count-lf.receipt'), verifier];
const original = JSON.parse(readFileSync(args[1], 'utf8'));
const proof = readFileSync(args[5]);
function changed(index, value) { const copy = [...args]; copy[index] = value; return copy; }
function file(name, bytes) { const path = join(dir, name); writeFileSync(path, bytes); return path; }
const tagged = data => 'sha256:' + createHash('sha256').update(data).digest('hex');

test('genuine native receipt verifies the same way in separate verifier processes', async () => {
  const first = await run(args);
  const result = JSON.parse(first);
  assert.equal(result.verdict, 'execution_verified');
  assert.equal(result.receipt_sha256, tagged(proof));
  assert.deepEqual(await run(args), first);
});

for (const [name, change] of [
  ['assignment', d => {d.assignment.assignment_id = 'second-assignment';}],
  ['room', d => {d.source.room_ref = 'second-room';}],
  ['project', d => {d.source.project_ref = 'second-project';}],
  ['candidate', d => {d.payload.candidate.candidate_id = 'second-candidate';}],
  ['policy', d => {d.payload.candidate.checker_policy_sha256 = tagged('second-policy');}],
]) {
  test('rejects substitution of the ' + name, async () => {
    const copy = structuredClone(original);
    change(copy);
    copy.payload_sha256 = tagged(canonicalJson(copy.payload));
    const path = file(name + '.json', canonicalJson(copy));
    await assert.rejects(() => run(changed(1, path)), name === 'policy' ? /unapproved checker policy/ : /public output mismatch/);
  });
}

test('rejects mismatched stage, input and delivered artifact', async () => {
  await assert.rejects(() => run(changed(2,'stage-02')), /public output mismatch/);
  await assert.rejects(() => run(changed(3,file('input','different input'))), /public output mismatch/);
  await assert.rejects(() => run(changed(4,file('artifact',Buffer.from([1,0,0,0])))), /candidate bytes mismatch/);
});

test('rejects even a consistently rehashed false result', async () => {
  const wrong = Buffer.from([9,0,0,0]);
  const copy = structuredClone(original);
  copy.payload.candidate.source.sha256 = tagged(wrong);
  copy.payload_sha256 = tagged(canonicalJson(copy.payload));
  const request = changed(1,file('false-result.json',canonicalJson(copy)));
  request[4] = file('false-result.le32',wrong);
  await assert.rejects(() => run(request), /public output mismatch/);
});

test('rejects a corrupt, truncated, extended or oversized receipt', async () => {
  const corrupt = Buffer.from(proof);
  corrupt[corrupt.length >>> 1] ^= 1;
  for (const [name, bytes] of [
    ['corrupt', corrupt], ['truncated', proof.subarray(0, 30)],
    ['extended', Buffer.concat([proof, Buffer.from([0])])], ['oversized', Buffer.alloc(8*1024*1024+1)],
  ]) {
    await assert.rejects(() => run(changed(5,file(name,bytes))), /receipt verification failed|exceeds profile limits/);
  }
});

test('an arbitrary successful executable cannot act as the local verifier', async () => {
  await assert.rejects(() => run(changed(6,'/bin/true')), /unapproved local verifier/);
});
