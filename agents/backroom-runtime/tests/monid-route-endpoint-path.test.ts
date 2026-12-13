import assert from 'node:assert/strict';
import test from 'node:test';
import { MONID_ROUTE_VERSION, parseQualifiedRoute, type MonidQualifiedRoute } from '../src/monid-contracts.ts';

const D = (ch: string) => `sha256:${ch.repeat(64)}`;

function route(overrides: Partial<MonidQualifiedRoute> = {}): MonidQualifiedRoute {
  return {
    version: MONID_ROUTE_VERSION,
    routeId: 'route-read-01',
    endpointId: '/search',
    providerId: 'provider-read-01',
    adapterRevision: D('1'),
    inspectedMetadataDigest: D('2'),
    effectClasses: ['read'],
    outputSemantics: 'Returns supplied-source evidence reads only; no external writes.',
    priceBound: { pricing: 'fixed', maxCostMinor: '0', currency: 'USD' },
    idempotency: { keyScope: 'route-read-01', windowMs: 604_800_000 },
    cancelBehavior: 'supported',
    artifactRules: ['artifact:findings'],
    qualificationOwner: 'qualifier-01',
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: '2027-06-01T00:00:00.000Z',
    lifecycle: 'qualified',
    ...overrides,
  };
}

// Every other Monid boundary (discovered/inspected endpoint, review receipt,
// registry record, run request) carries endpointId as the endpoint PATH
// (for example '/search'), and qualify/run compare route.endpointId against
// that path. The route parser must accept the same grammar, or no parsed
// route can ever qualify or run.
test('parseQualifiedRoute accepts an endpoint path endpointId', () => {
  assert.equal(parseQualifiedRoute(route()).endpointId, '/search');
  assert.equal(parseQualifiedRoute(route({ endpointId: '/users/{id}' })).endpointId, '/users/{id}');
});

test('parseQualifiedRoute refuses a non-path endpointId', () => {
  assert.throws(() => parseQualifiedRoute(route({ endpointId: 'endpoint-read-01' })));
  assert.throws(() => parseQualifiedRoute(route({ endpointId: '/search?debug=1' })));
  assert.throws(() => parseQualifiedRoute(route({ endpointId: '/../admin' })));
});
