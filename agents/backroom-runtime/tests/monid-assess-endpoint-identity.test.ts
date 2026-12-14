import assert from 'node:assert/strict';
import test from 'node:test';
import { MONID_ROUTE_VERSION, type MonidQualifiedRoute } from '../src/monid-contracts.ts';
import {
  MONID_ADAPTER_REVISION,
  MONID_ADAPTER_VERSION,
  MonidAdapterError,
  type MonidInspectedEndpoint,
} from '../src/monid-http-adapter.ts';
import {
  MONID_QUALIFICATION_VERSION,
  MonidEndpointRegistry,
  type MonidQualifyInput,
} from '../src/monid-endpoint-registry.ts';

const NOW = Date.parse('2026-12-11T00:00:00.000Z');
const D = (ch: string) => `sha256:${ch.repeat(64)}`;

const inspected: MonidInspectedEndpoint = {
  version: MONID_ADAPTER_VERSION,
  providerId: 'exa',
  endpointId: '/search',
  method: 'POST',
  description: 'Web search.',
  price: {
    pricing: 'fixed',
    amountMinor: '10000',
    currency: 'USD',
    pricingType: 'PER_CALL',
    rawPrice: {},
  },
  notes: [],
  tags: [],
  categories: [],
  inputSchema: { requiredBodyFields: [] },
  inspectedAt: '2026-12-11T00:00:00.000Z',
  schemaDigest: D('a'),
  metadataDigest: D('b'),
  rawInspect: {},
};

const route: MonidQualifiedRoute = {
  version: MONID_ROUTE_VERSION,
  routeId: 'route-exa-search-01',
  endpointId: '/search',
  providerId: 'exa',
  adapterRevision: D('c'),
  inspectedMetadataDigest: D('b'),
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
};

const input: MonidQualifyInput = {
  route,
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
    providerId: 'exa',
    endpointId: '/search',
    schemaDigest: D('a'),
    inspectedMetadataDigest: D('b'),
    maxCostMinor: '10000',
    kind: 'fixture',
  },
};

const isMismatch = (error: unknown) =>
  error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_MISMATCH';

test('assess refuses a fresh inspection of another provider or endpoint', () => {
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, input);
  const otherProvider = { ...structuredClone(inspected), providerId: 'other', metadataDigest: D('e') };
  const otherEndpoint = { ...structuredClone(inspected), endpointId: '/other', metadataDigest: D('e') };
  assert.throws(() => registry.assess(record, otherProvider, NOW), isMismatch);
  assert.throws(() => registry.assess(record, otherEndpoint, NOW), isMismatch);
  const metadataChanged = { ...structuredClone(inspected), metadataDigest: D('e') };
  assert.equal(registry.assess(record, metadataChanged, NOW).drift, 'metadata');
});

test('applyAssessment refuses a swapped fresh inspection or another record assessment', () => {
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, input);
  const metadataChanged = { ...structuredClone(inspected), metadataDigest: D('e') };
  const assessment = registry.assess(record, metadataChanged, NOW);
  const swapped = { ...metadataChanged, providerId: 'other' };
  assert.throws(() => registry.applyAssessment(record, swapped, assessment), isMismatch);
  assert.throws(
    () => registry.applyAssessment(record, metadataChanged, { ...assessment, recordId: 'rec-other' }),
    isMismatch,
  );
  assert.equal(registry.get('exa', '/search')?.inspectedMetadataDigest, D('b'));
  const refreshed = registry.applyAssessment(record, metadataChanged, assessment);
  assert.equal(refreshed.lifecycle, 'qualified');
  assert.equal(refreshed.inspectedMetadataDigest, D('e'));
});
