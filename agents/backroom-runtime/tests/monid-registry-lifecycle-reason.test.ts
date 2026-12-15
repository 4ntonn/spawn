import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { MONID_ROUTE_VERSION } from '../src/monid-contracts.ts';
import {
  MONID_ADAPTER_REVISION,
  MonidHttpAdapter,
} from '../src/monid-http-adapter.ts';
import {
  MONID_QUALIFICATION_VERSION,
  MonidEndpointRegistry,
} from '../src/monid-endpoint-registry.ts';

const fixturesPath = fileURLToPath(
  new NodeURL('./fixtures/monid-http-fixtures.json', import.meta.url),
);
const corpus = JSON.parse(readFileSync(fixturesPath, 'utf8')) as {
  fixtures: Array<{
    name: string;
    response: { status: number; body: unknown };
  }>;
};

test('a restored monid record cannot be qualified with an invalidation reason, or invalidated without one', async () => {
  const fixture = corpus.fixtures.find(
    (entry) => entry.name === 'inspect-exa-search',
  );
  assert.ok(fixture);
  const inspected = await new MonidHttpAdapter(async () => ({
    status: fixture.response.status,
    headers: {},
    text: JSON.stringify(fixture.response.body),
  })).inspect('exa', '/search');
  const registry = new MonidEndpointRegistry();
  registry.qualify(inspected, {
    route: {
      version: MONID_ROUTE_VERSION,
      routeId: 'route-exa-search-01',
      endpointId: '/search',
      providerId: 'exa',
      adapterRevision: MONID_ADAPTER_REVISION,
      inspectedMetadataDigest: inspected.metadataDigest,
      effectClasses: ['read'],
      outputSemantics: 'Web search results.',
      priceBound: { pricing: 'fixed', maxCostMinor: '10000', currency: 'USD' },
      idempotency: { keyScope: 'route-exa-search-01', windowMs: 604_800_000 },
      cancelBehavior: 'supported',
      artifactRules: ['artifact:findings'],
      qualificationOwner: 'qualifier-01',
      validFrom: '2026-12-01T00:00:00.000Z',
      validUntil: '2027-06-01T00:00:00.000Z',
      lifecycle: 'qualified',
    },
    effectClass: 'read',
    outputContract: 'spawn.findings.v1',
    billingBounds: { maxCostMinor: '10000', currency: 'USD' },
    retryBehavior: { maxAttempts: 2, baseBackoffMs: 500 },
    reviewReceipt: {
      version: MONID_QUALIFICATION_VERSION,
      receiptId: 'q-rec-exa-search-01',
      reviewer: 'reviewer-01',
      reviewedAt: '2026-12-11T00:00:00.000Z',
      adapterRevision: MONID_ADAPTER_REVISION,
      providerId: inspected.providerId,
      endpointId: inspected.endpointId,
      schemaDigest: inspected.schemaDigest,
      inspectedMetadataDigest: inspected.metadataDigest,
      maxCostMinor: '10000',
      kind: 'fixture',
    },
  });
  const serialized = registry.serialize();
  assert.equal(
    MonidEndpointRegistry.parse(serialized).list()[0].lifecycle,
    'qualified',
  );
  const qualifiedWithReason = JSON.parse(serialized);
  qualifiedWithReason[0].invalidationReason = 'MONID_DRIFT_SCHEMA';
  assert.throws(() =>
    MonidEndpointRegistry.parse(JSON.stringify(qualifiedWithReason)),
  );
  const invalidatedWithoutReason = JSON.parse(serialized);
  invalidatedWithoutReason[0].lifecycle = 'invalidated';
  assert.throws(() =>
    MonidEndpointRegistry.parse(JSON.stringify(invalidatedWithoutReason)),
  );
  const invalidatedWithReason = JSON.parse(serialized);
  invalidatedWithReason[0].lifecycle = 'invalidated';
  invalidatedWithReason[0].invalidationReason = 'MONID_DRIFT_SCHEMA';
  assert.equal(
    MonidEndpointRegistry.parse(JSON.stringify(invalidatedWithReason)).list()[0]
      .lifecycle,
    'invalidated',
  );
});
