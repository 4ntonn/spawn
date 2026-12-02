import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDisclosurePlan } from '../src/disclosure-policy.ts';
import { disclosureFixture } from './fixtures/disclosure-policy.ts';

type Fixture = ReturnType<typeof disclosureFixture>;
const check = (f: Fixture) => checkDisclosurePlan(f.context, f.snapshot, f.observed);
const invalid = { status: 'deny', reason: 'invalid_input' };

test('the plain fixture still matches', () => {
  assert.deepEqual(check(disclosureFixture()), { status: 'match' });
});

const inherited: [string, (f: Fixture) => void][] = [
  ['context', f => { f.context = Object.create(f.context); }],
  ['snapshot', f => { f.snapshot = Object.create(f.snapshot); }],
  ['observed plan', f => { f.observed = Object.create(f.observed); }],
  ['qualification', f => { f.snapshot.qualifications[0] = Object.create(f.snapshot.qualifications[0]); }],
  ['qualification subject edge', f => {
    f.snapshot.qualifications[0].subject = Object.create(f.snapshot.qualifications[0].subject);
  }],
  ['OpenRouter policy', f => {
    f.snapshot.qualifications[0].openrouter = Object.create(f.snapshot.qualifications[0].openrouter!);
  }],
  ['observed edge', f => { f.observed.edges[0] = Object.create(f.observed.edges[0]); }],
];

for (const [name, change] of inherited) {
  test(`an inherited ${name} is invalid input, not a match`, () => {
    const f = disclosureFixture();
    change(f);
    assert.deepEqual(check(f), invalid);
  });
}

test('an accessor field is invalid input, not a match', () => {
  const f = disclosureFixture();
  const now = f.context.now_ms;
  delete (f.context as Partial<Fixture['context']>).now_ms;
  Object.defineProperty(f.context, 'now_ms', { enumerable: true, get: () => now });
  assert.deepEqual(check(f), invalid);
});
