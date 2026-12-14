import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { researchReplySchema } from '../src/research-contracts.ts';

const digest = `sha256:${'a'.repeat(64)}`;
function reply() {
  return {
    version: 'spawn.native-research-model-result.v2',
    binding_hash: digest,
    wire_sha256: digest,
    operation_id: 'op_1',
    provenance: 'synthetic_native',
    output: 'A cited finding.',
    output_hash: digest,
    capture_hash: digest,
    input_tokens: 10,
    output_tokens: 5,
    accounting: 'settled',
  };
}

test('a research reply output must contain visible, well-formed text', () => {
  assert.equal(v.safeParse(researchReplySchema, reply()).success, true);
  assert.equal(v.safeParse(researchReplySchema, { ...reply(), output: 'Cafe\u0301 finding' }).success, true);
  for (const blank of ['\u200b', '\u2800', '\u0301', '   ', '\ud800']) {
    assert.equal(v.safeParse(researchReplySchema, { ...reply(), output: blank }).success, false);
  }
});
