import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { MONID_ROUTE_VERSION, type MonidQualifiedRoute } from '../src/monid-contracts.ts';
import {
  MONID_ADAPTER_REVISION,
  MONID_ADAPTER_VERSION,
  MonidAdapterError,
  monidPriceInterpretationSchema,
  type MonidInspectedEndpoint,
  type MonidPriceInterpretation,
} from '../src/monid-http-adapter.ts';
import {
  MONID_QUALIFICATION_VERSION,
  MonidEndpointRegistry,
  type MonidQualifyInput,
} from '../src/monid-endpoint-registry.ts';

const D = (ch: string) => `sha256:${ch.repeat(64)}`;

function price(
  pricing: MonidPriceInterpretation['pricing'],
  pricingType: MonidPriceInterpretation['pricingType'],
  amountMinor = '10000',
): MonidPriceInterpretation {
  return { pricing, amountMinor, currency: 'USD', pricingType, rawPrice: {} };
}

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

function inspectedWith(priceValue: MonidPriceInterpretation): MonidInspectedEndpoint {
  return {
    version: MONID_ADAPTER_VERSION,
    providerId: 'exa',
    endpointId: '/search',
    method: 'POST',
    description: 'Web search.',
    price: priceValue,
    notes: [],
    tags: [],
    categories: [],
    inputSchema: { requiredBodyFields: [] },
    inspectedAt: '2026-12-11T00:00:00.000Z',
    schemaDigest: D('a'),
    metadataDigest: D('b'),
    rawInspect: {},
  };
}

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

test('the price schema refuses a kind that contradicts its pricing type', () => {
  for (const bad of [
    price('metered', 'PER_CALL'),
    price('metered', 'PER_RESULT'),
    price('fixed', 'METERED'),
    price('fixed', 'PER_UNIT'),
  ]) {
    assert.equal(v.safeParse(monidPriceInterpretationSchema, bad).success, false);
  }
  for (const good of [
    price('fixed', 'PER_CALL'),
    price('fixed', 'PER_RESULT'),
    price('metered', 'METERED'),
    price('metered', 'PER_UNIT'),
  ]) {
    assert.equal(v.safeParse(monidPriceInterpretationSchema, good).success, true);
  }
});

test('qualify refuses a per-call price over the bound even when labelled metered', () => {
  const registry = new MonidEndpointRegistry();
  assert.throws(
    () => registry.qualify(inspectedWith(price('metered', 'PER_CALL', '20000')), input),
    (error: unknown) =>
      error instanceof MonidAdapterError &&
      error.code === 'MONID_REGISTRY_PRICE_EXCEEDS_BOUND',
  );
  assert.equal(registry.list().length, 0);
});

test('qualify refuses a contradictory price kind and still accepts consistent prices', () => {
  assert.throws(() =>
    new MonidEndpointRegistry().qualify(inspectedWith(price('fixed', 'METERED')), input),
  );
  const fixed = new MonidEndpointRegistry().qualify(
    inspectedWith(price('fixed', 'PER_CALL')),
    input,
  );
  assert.equal(fixed.lifecycle, 'qualified');
  const metered = new MonidEndpointRegistry().qualify(
    inspectedWith(price('metered', 'PER_UNIT', '2000')),
    input,
  );
  assert.equal(metered.lifecycle, 'qualified');
});

test('unsupported FREE pricing cannot bypass the schema or registry; zero PER_CALL remains valid', () => {
  for (const amount of ['20000', '0']) {
    const unsupported = price('fixed', 'FREE' as MonidPriceInterpretation['pricingType'], amount);
    assert.equal(v.safeParse(monidPriceInterpretationSchema, unsupported).success, false);
    const registry = new MonidEndpointRegistry();
    assert.throws(() => registry.qualify(inspectedWith(unsupported), input));
    assert.equal(registry.list().length, 0);
  }
  const free = price('fixed', 'PER_CALL', '0');
  assert.equal(v.safeParse(monidPriceInterpretationSchema, free).success, true);
  assert.equal(new MonidEndpointRegistry().qualify(inspectedWith(free), input).priceInterpretation.amountMinor, '0');
});
