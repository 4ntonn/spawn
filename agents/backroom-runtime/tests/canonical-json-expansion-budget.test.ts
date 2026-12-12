import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson } from '../src/contracts.ts';

test('canonicalJson refuses a shared-object DAG instead of expanding it', () => {
  // 21 distinct objects, depth 20 (inside the depth cap), but the canonical
  // form has 2^20 leaves: on the base code this returns ~21M characters.
  let dag: unknown = { v: 'x' };
  for (let i = 0; i < 20; i++) dag = { a: dag, b: dag };
  assert.throws(() => canonicalJson(dag), /NATIVE_JSON_TOO_LARGE/);
});

test('canonicalJson refuses an array repeating one long string', () => {
  // One 1M-character string referenced 200 times: ~200M output characters
  // from a tiny graph, although the node count is only 201.
  const big = 'x'.repeat(1_000_000);
  assert.throws(() => canonicalJson(Array(200).fill(big)), /NATIVE_JSON_TOO_LARGE/);
});

test('canonicalJson still encodes ordinary and large legitimate inputs', () => {
  assert.equal(canonicalJson({ b: [1, 'two', null, true], a: { c: 3 } }),
    '{"a":{"c":3},"b":[1,"two",null,true]}');
  // Above the largest legitimate caller input (~164k characters for a
  // research binding basis), well below the expansion budget.
  const text = 'y'.repeat(200_000);
  assert.equal(canonicalJson({ message: text }), `{"message":"${text}"}`);
  const shared = { v: 'x' };
  assert.equal(canonicalJson({ a: shared, b: shared }), '{"a":{"v":"x"},"b":{"v":"x"}}');
});
