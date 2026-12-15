import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import {
  MONID_ENDPOINT_RECORD_VERSION,
  MONID_QUALIFICATION_VERSION,
  monidQualifiedEndpointRecordSchema,
} from '../src/monid-endpoint-registry.ts';

const D = (ch: string) => `sha256:${ch.repeat(64)}`;

function record(invalidationReason: string) {
  return {
    version: MONID_ENDPOINT_RECORD_VERSION,
    recordId: 'rec-exa-search-01',
    providerId: 'exa',
    endpointId: '/search',
    routeId: 'route-exa-search-01',
    adapterRevision: D('a'),
    inspectedAt: '2026-12-11T00:00:00.000Z',
    inspectedMetadataDigest: D('b'),
    reviewedMetadataDigest: D('b'),
    schemaDigest: D('c'),
    method: 'POST',
    effectClass: 'read',
    outputContract: 'spawn.findings.v1',
    priceInterpretation: {
      pricing: 'fixed',
      amountMinor: '100',
      currency: 'USD',
      pricingType: 'PER_CALL',
      rawPrice: null,
    },
    billingBounds: { maxCostMinor: '10000', currency: 'USD' },
    retryBehavior: { maxAttempts: 2, baseBackoffMs: 500 },
    cancelBehavior: 'supported',
    qualificationReceipt: {
      version: MONID_QUALIFICATION_VERSION,
      receiptId: 'q-rec-exa-search-01',
      reviewer: 'reviewer-01',
      reviewedAt: '2026-12-11T00:00:00.000Z',
      adapterRevision: D('a'),
      providerId: 'exa',
      endpointId: '/search',
      schemaDigest: D('c'),
      inspectedMetadataDigest: D('b'),
      maxCostMinor: '10000',
      kind: 'fixture',
    },
    lifecycle: 'invalidated',
    invalidationReason,
    requiresRemoteImmutability: false,
  };
}

test('an invalidation reason of only blank-rendering characters names nothing', () => {
  for (const blank of ['   ', '\u200b\u2800', '\u115f', '\u0301', '\u0085']) {
    assert.equal(
      v.safeParse(monidQualifiedEndpointRecordSchema, record(blank)).success,
      false,
      JSON.stringify(blank),
    );
  }
  assert.equal(
    v.safeParse(
      monidQualifiedEndpointRecordSchema,
      record('MONID_DRIFT_SCHEMA'),
    ).success,
    true,
  );
});
