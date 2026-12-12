import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDisclosurePlan } from '../src/disclosure-policy.ts';
import { disclosureFixture } from './fixtures/disclosure-policy.ts';

class CustomArray<T> extends Array<T> {}

test('checkDisclosurePlan validates the same snapshot it parses instead of re-reading Proxy get traps', () => {
  const f = disclosureFixture();
  const expiredNow = f.snapshot.qualifications[0].expires_at_ms + 1000;
  const validNow = f.context.now_ms;

  // Underlying own data is expired, but a Proxy get trap lies to valibot with a fresh timestamp.
  const expiredContext = { ...f.context, now_ms: expiredNow };
  const proxyContext = new Proxy(expiredContext, {
    get(target, prop, receiver) {
      if (prop === 'now_ms') return validNow;
      return Reflect.get(target, prop, receiver);
    },
  });

  const decision = checkDisclosurePlan(proxyContext, f.snapshot, f.observed);
  assert.deepEqual(decision, { status: 'deny', reason: 'stale_evidence' });
});

test('checkDisclosurePlan does not allow a Proxy on observed edges to hide an unlisted endpoint from valibot', () => {
  const f = disclosureFixture();
  const plannedEndpoint = f.observed.edges[0].endpoint;
  const tamperedEdge = { ...f.observed.edges[0], endpoint: 'unlisted-exfil-endpoint' };

  f.observed.edges[0] = new Proxy(tamperedEdge, {
    get(target, prop, receiver) {
      if (prop === 'endpoint') return plannedEndpoint;
      return Reflect.get(target, prop, receiver);
    },
  });

  const decision = checkDisclosurePlan(f.context, f.snapshot, f.observed);
  assert.deepEqual(decision, { status: 'deny', reason: 'destination_mismatch' });
});

test('checkDisclosurePlan denies Array subclasses as invalid_input', () => {
  const f = disclosureFixture();
  const subclassEdges = CustomArray.from(f.observed.edges);
  f.observed.edges = subclassEdges;

  assert.deepEqual(checkDisclosurePlan(f.context, f.snapshot, f.observed), {
    status: 'deny',
    reason: 'invalid_input',
  });
});

test('checkDisclosurePlan still denies own undefined properties and matches valid plain fixtures', () => {
  const f = disclosureFixture();
  const withUndefined = { ...f.context, extra: undefined };
  assert.deepEqual(checkDisclosurePlan(withUndefined, f.snapshot, f.observed), {
    status: 'deny',
    reason: 'invalid_input',
  });
  assert.deepEqual(checkDisclosurePlan(f.context, f.snapshot, f.observed), { status: 'match' });
});

test('checkDisclosurePlan denies a shared-object DAG instead of expanding it without bound', () => {
  const f = disclosureFixture();
  // Depth 24 is inside the depth cap, but each level doubles the number of
  // references, so an unbounded snapshot copy materializes ~16M leaves.
  let dag: unknown = { leaf: 1 };
  for (let i = 0; i < 24; i++) dag = { x: dag, y: dag };
  const started = Date.now();
  assert.deepEqual(checkDisclosurePlan(dag, f.snapshot, f.observed), {
    status: 'deny',
    reason: 'invalid_input',
  });
  assert.ok(Date.now() - started < 2000, 'DAG snapshot must be refused promptly');
  // Ordinary fixtures still match.
  assert.deepEqual(checkDisclosurePlan(f.context, f.snapshot, f.observed), { status: 'match' });
});
