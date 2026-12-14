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

// Moving the path validator into contracts changes the adapter module, so
// the revision qualifications bind must move with it (gl4sspr1sm review):
// recompute by the documented recipe and keep the docs example in sync.
// Records qualified under the previous revision are held for reassessment
// by the registry (monid-endpoint-registry.test.ts).
test('adapter revision is recomputed for this change and documented', async () => {
  const { createHash } = await import('node:crypto');
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath, URL: NodeURL } = await import('node:url');
  const { MONID_ADAPTER_REVISION } = await import('../src/monid-http-adapter.ts');
  const adapter = readFileSync(fileURLToPath(new NodeURL('../src/monid-http-adapter.ts', import.meta.url)), 'utf8');
  const normalized = adapter.replace(
    /(MONID_ADAPTER_REVISION =\s*\n\s*'sha256:)[0-9a-f]{64}(')/,
    `$1${'0'.repeat(64)}$2`,
  );
  const fixtures = readFileSync(fileURLToPath(new NodeURL('./fixtures/monid-http-fixtures.json', import.meta.url)));
  const contracts = readFileSync(new NodeURL('../src/monid-contracts.ts', import.meta.url));
  const digest = createHash('sha256').update(normalized, 'utf8').update(Buffer.from([0]))
    .update(contracts).update(Buffer.from([0])).update(fixtures).digest('hex');
  assert.equal(MONID_ADAPTER_REVISION, `sha256:${digest}`);
  assert.notEqual(MONID_ADAPTER_REVISION, 'sha256:e4d9975d99203b6805480fc8c51b1e748667e5d1f43a585d939c34078254b7e5');
  const docs = readFileSync(fileURLToPath(new NodeURL('../../../docs/monid-http-adapter.md', import.meta.url)), 'utf8');
  assert.ok(docs.includes(`| Adapter revision | \`${MONID_ADAPTER_REVISION}\` |`));
});
