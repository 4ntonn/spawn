import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyDelivery, DELTA_OPENVM_PROFILE } from '../../verify.mjs';
import { verifyDeltaOpenVmBytes } from './verify.mjs';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const localVerifier = process.env.SPAWN_OPENVM_VERIFIER;
assert.ok(localVerifier, 'set SPAWN_OPENVM_VERIFIER to the approved OpenVM verifier');
const stage = 'delta-w6-collinear';

for (const [name, expected] of [['pass','pass'],['reject','reject'],['quad','pass']]) {
  test('the native Delta application proof certifies '+name+' as '+expected, async () => {
    const result = await verifyDelivery(DELTA_OPENVM_PROFILE, path('../fixtures/'+name+'.json'), stage,
      path('../fixtures/'+name+'.bin'), path('../fixtures/'+name+'.le32'), path('./fixtures/'+name+'.app.proof'), localVerifier);
    assert.equal(result.verdict,'execution_verified');
    assert.equal(result.check_outcome,expected);
  });
}

test('a corrected candidate requires its own proof and its real predicate result', async () => {
  const get = name => readFileSync(path(name));
  const request = { delivery: JSON.parse(get('../fixtures/reject.json')), stage, localVerifier,
    input: get('../fixtures/reject.bin'), artifact: get('../fixtures/reject.le32'), receipt: get('./fixtures/pass.app.proof') };
  await assert.rejects(verifyDeltaOpenVmBytes(request), /verification failed/);
  request.receipt = get('./fixtures/reject.app.proof');
  request.artifact = get('../fixtures/pass.le32');
  await assert.rejects(verifyDeltaOpenVmBytes(request), /verification failed/);
});

test('the previous count-LF program cannot certify a Delta result', async () => {
  const get = name => readFileSync(path(name));
  await assert.rejects(verifyDeltaOpenVmBytes({ delivery: JSON.parse(get('../fixtures/pass.json')), stage, localVerifier,
    input: get('../fixtures/pass.bin'), artifact: get('../fixtures/pass.le32'), receipt: get('../../openvm/fixtures/count-lf.app.proof') }),
  /unexpected executable/);
});
