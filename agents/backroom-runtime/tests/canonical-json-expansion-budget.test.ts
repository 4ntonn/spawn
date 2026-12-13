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

test('canonicalJson charges strings and keys at their escaped length', () => {
  // 200k control characters are well under the raw-length budget, but each
  // encodes as \u0000, so the canonical form is ~1.2M characters: past the
  // 1,000,000-unit output budget. On the base code both forms return.
  const controls = '\u0000'.repeat(200_000);
  assert.throws(() => canonicalJson(controls), /NATIVE_JSON_TOO_LARGE/);
  assert.throws(() => canonicalJson({ [controls]: 1 }), /NATIVE_JSON_TOO_LARGE/);
  // Small escaped strings still encode exactly as JSON.stringify does.
  assert.equal(canonicalJson({ a: 'x\ny"z\\' }), '{"a":"x\\ny\\"z\\\\"}');
  assert.equal(canonicalJson('\ud800'), '"\\ud800"');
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

test('canonicalJson charges number leaves at their encoded length', () => {
  let dag: unknown = [1.7976931348623157e308];
  for (let i = 0; i < 18; i++) dag = [dag, dag];
  assert.throws(() => canonicalJson(dag), /NATIVE_JSON_TOO_LARGE/);
  assert.equal(canonicalJson({ b: [1, null, true, false], a: 1.5 }),
    '{"a":1.5,"b":[1,null,true,false]}');
});
