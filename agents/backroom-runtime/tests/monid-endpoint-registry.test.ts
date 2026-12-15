import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { MONID_ROUTE_VERSION, type MonidQualifiedRoute } from '../src/monid-contracts.ts';
import {
  MONID_ADAPTER_REVISION,
  MonidAdapterError,
  MonidHttpAdapter,
  canonicalJson,
  sha256Digest,
  type MonidInspectedEndpoint,
  type MonidTransport,
} from '../src/monid-http-adapter.ts';
import {
  MONID_QUALIFICATION_VERSION,
  MonidEndpointRegistry,
  createAllowlistReviewVerifier,
  type MonidQualifyInput,
  type MonidReviewReceipt,
  type MonidReviewVerifier,
} from '../src/monid-endpoint-registry.ts';

const fixturesPath = fileURLToPath(new NodeURL('./fixtures/monid-http-fixtures.json', import.meta.url));
const corpus = JSON.parse(readFileSync(fixturesPath, 'utf8')) as {
  fixtures: Array<{ name: string; response: { status: number; headers?: Record<string, string>; body: unknown } }>;
};
const D = (ch: string) => `sha256:${ch.repeat(64)}`;
const NOW = Date.parse('2026-12-11T00:00:00.000Z');

function transportFor(name: string): MonidTransport {
  const fx = corpus.fixtures.find((entry) => entry.name === name);
  assert.ok(fx, `fixture ${name} exists`);
  return async () => ({ status: fx.response.status, headers: fx.response.headers ?? {}, text: JSON.stringify(fx.response.body) });
}

async function inspectedExa(): Promise<MonidInspectedEndpoint> {
  return new MonidHttpAdapter(transportFor('inspect-exa-search')).inspect('exa', '/search');
}

async function inspectedFirecrawl(): Promise<MonidInspectedEndpoint> {
  return new MonidHttpAdapter(transportFor('inspect-metered-firecrawl-scrape')).inspect('firecrawl', '/scrape');
}

function route(overrides: Partial<MonidQualifiedRoute> = {}): MonidQualifiedRoute {
  return {
    version: MONID_ROUTE_VERSION,
    routeId: 'route-exa-search-01',
    endpointId: '/search',
    providerId: 'exa',
    adapterRevision: D('a'),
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
    ...overrides,
  };
}

/**
 * A review receipt bound to the exact inspection being qualified. The
 * default is the documented fixture receipt (reviewer `reviewer-01`, kind
 * `fixture`): it qualifies a record for drift coverage but the record can
 * never admit a real call. Pass `kind: 'independent'` where admission is
 * under test.
 */
function reviewReceiptFor(inspected: MonidInspectedEndpoint, overrides: Partial<MonidReviewReceipt> = {}): MonidReviewReceipt {
  return {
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
    ...overrides,
  };
}

function qualifyInput(inspected: MonidInspectedEndpoint, overrides: Partial<MonidQualifyInput> = {}): MonidQualifyInput {
  const input: MonidQualifyInput = {
    route: route(),
    effectClass: 'read',
    outputContract: 'spawn.findings.v1',
    billingBounds: { maxCostMinor: '10000', currency: 'USD' },
    retryBehavior: { maxAttempts: 2, baseBackoffMs: 500 },
    reviewReceipt: reviewReceiptFor(inspected),
    ...overrides,
  };
  // Keep the receipt bound to the billing bound being tested, unless the
  // test supplies its own receipt (for example a deliberately mismatched one).
  if (overrides.reviewReceipt === undefined) {
    input.reviewReceipt = reviewReceiptFor(inspected, { maxCostMinor: input.billingBounds.maxCostMinor });
  }
  return input;
}

/**
 * A trusted review verifier that trusts exactly the given receipts — their
 * full bindings (receipt id, reviewer, adapter revision, endpoint,
 * inspected digests and billing bound). A registry wired with it accepts
 * only those receipts as independent reviews.
 */
function verifierFor(...receipts: MonidReviewReceipt[]): MonidReviewVerifier {
  return createAllowlistReviewVerifier(
    receipts.map((receipt) => ({
      receiptId: receipt.receiptId,
      reviewer: receipt.reviewer,
      adapterRevision: receipt.adapterRevision,
      providerId: receipt.providerId,
      endpointId: receipt.endpointId,
      schemaDigest: receipt.schemaDigest,
      inspectedMetadataDigest: receipt.inspectedMetadataDigest,
      maxCostMinor: receipt.maxCostMinor,
    })),
  );
}

/** A registry wired with a verifier trusting exactly this receipt. */
function trustedRegistry(receipt: MonidReviewReceipt): MonidEndpointRegistry {
  return new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], { reviewVerifier: verifierFor(receipt) });
}

test('qualify pins the inspected endpoint, price and reviewer', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));
  assert.equal(record.recordId, 'rec-exa-search-74306353edd3025e');
  assert.equal(record.providerId, 'exa');
  assert.equal(record.endpointId, '/search');
  assert.equal(record.routeId, 'route-exa-search-01');
  assert.equal(record.method, 'POST');
  assert.equal(record.effectClass, 'read');
  assert.equal(record.adapterRevision, MONID_ADAPTER_REVISION);
  assert.equal(record.priceInterpretation.pricing, 'fixed');
  assert.equal(record.priceInterpretation.amountMinor, '10000');
  assert.equal(record.billingBounds.maxCostMinor, '10000');
  assert.equal(record.lifecycle, 'qualified');
  assert.equal(record.qualificationReceipt.reviewer, 'reviewer-01');
  assert.equal(record.requiresRemoteImmutability, false);
  assert.equal(record.schemaDigest, inspected.schemaDigest);
  assert.equal(record.inspectedMetadataDigest, inspected.metadataDigest);
  assert.equal(record.reviewedMetadataDigest, inspected.metadataDigest);
  assert.equal(registry.get('exa', '/search')?.recordId, record.recordId);
  assert.equal(registry.listQualified().length, 1);
});

test('qualify accepts a metered price; the bound applies per run, not per call', async () => {
  const inspected = await inspectedFirecrawl();
  const registry = new MonidEndpointRegistry();
  const meteredRoute = route({
    routeId: 'route-firecrawl-scrape-01',
    endpointId: '/scrape',
    providerId: 'firecrawl',
    priceBound: { pricing: 'metered', maxCostMinor: '50000', currency: 'USD' },
  });
  const record = registry.qualify(inspected, qualifyInput(inspected, { route: meteredRoute, billingBounds: { maxCostMinor: '50000', currency: 'USD' } }));
  assert.equal(record.priceInterpretation.pricing, 'metered');
  assert.equal(record.priceInterpretation.amountMinor, '2000');
  assert.equal(record.billingBounds.maxCostMinor, '50000');
  assert.equal(record.lifecycle, 'qualified');
});

test('qualify refuses bad routes, mismatches, price overruns and self-review', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const expectCode = (code: string) => (error: unknown) => error instanceof MonidAdapterError && error.code === code;
  assert.throws(() => registry.qualify(inspected, qualifyInput(inspected, { route: route({ lifecycle: 'discovered' }) })), expectCode('MONID_REGISTRY_NOT_QUALIFIED'));
  assert.throws(() => registry.qualify(inspected, qualifyInput(inspected, { route: route({ revocationReason: 'abuse' }) })), expectCode('MONID_REGISTRY_NOT_QUALIFIED'));
  assert.throws(() => registry.qualify(inspected, qualifyInput(inspected, { route: route({ providerId: 'other' }) })), expectCode('MONID_REGISTRY_MISMATCH'));
  assert.throws(() => registry.qualify(inspected, qualifyInput(inspected, { route: route({ endpointId: '/other' }) })), expectCode('MONID_REGISTRY_MISMATCH'));
  assert.throws(() => registry.qualify(inspected, qualifyInput(inspected, { effectClass: 'financial' })), expectCode('MONID_REGISTRY_MISMATCH'));
  assert.throws(() => registry.qualify(inspected, qualifyInput(inspected, { billingBounds: { maxCostMinor: '5000', currency: 'USD' } })), expectCode('MONID_REGISTRY_MISMATCH'));
  const pricey = structuredClone(inspected);
  pricey.price = { ...pricey.price, amountMinor: '20000' };
  assert.throws(() => registry.qualify(pricey, qualifyInput(inspected)), expectCode('MONID_REGISTRY_PRICE_EXCEEDS_BOUND'));
  assert.throws(() => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { reviewer: 'adapter' }) })), expectCode('MONID_REGISTRY_REVIEW_INVALID'));
  assert.throws(() => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { reviewer: 'system' }) })), expectCode('MONID_REGISTRY_REVIEW_INVALID'));
  assert.equal(registry.list().length, 0);
});

test('assess finds no drift on a fresh inspection and is pure', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));
  const assessment = registry.assess(record, inspected, NOW);
  assert.equal(assessment.drift, 'none');
  assert.equal(assessment.invalidated, false);
  assert.match(assessment.report, /Drift: none/);
  assert.equal(registry.get('exa', '/search')?.lifecycle, 'qualified');
});

test('assess detects schema, effect, price, metadata and adapter drift in priority order', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));

  const schemaChanged = structuredClone(inspected);
  schemaChanged.schemaDigest = D('e');
  assert.equal(registry.assess(record, schemaChanged, NOW).drift, 'schema');

  const methodChanged = structuredClone(inspected);
  methodChanged.method = 'PUT';
  assert.equal(registry.assess(record, methodChanged, NOW).drift, 'effect');

  const priceChanged = structuredClone(inspected);
  priceChanged.price = { ...priceChanged.price, amountMinor: '20000' };
  assert.equal(registry.assess(record, priceChanged, NOW).drift, 'price');

  const metadataChanged = structuredClone(inspected);
  metadataChanged.metadataDigest = D('e');
  const metadataAssessment = registry.assess(record, metadataChanged, NOW);
  assert.equal(metadataAssessment.drift, 'metadata');
  assert.equal(metadataAssessment.invalidated, false);

  const adapterChanged = structuredClone(record);
  adapterChanged.adapterRevision = D('e');
  const adapterAssessment = registry.assess(adapterChanged, inspected, NOW);
  assert.equal(adapterAssessment.drift, 'adapter');
  assert.equal(adapterAssessment.invalidated, true);
});

test('assess retires a record past its sunset', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));
  const retired = structuredClone(inspected);
  retired.deprecation = {
    target: 'exa#/search',
    message: 'Replaced by /v2-search.',
    deprecatedAt: '2026-10-01T00:00:00.000Z',
    sunsetAt: '2026-11-01T00:00:00.000Z',
    query: 'search the web',
  };
  const assessment = registry.assess(record, retired, NOW);
  assert.equal(assessment.drift, 'retired');
  assert.equal(assessment.invalidated, true);
  // Before the sunset the same deprecation does not retire.
  assert.equal(registry.assess(record, retired, Date.parse('2026-10-15T00:00:00.000Z')).drift, 'none');
});

test('applyAssessment invalidates on drift, refreshes metadata-only changes, retires on sunset', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));

  const schemaChanged = structuredClone(inspected);
  schemaChanged.schemaDigest = D('e');
  const schemaAssessment = registry.assess(record, schemaChanged, NOW);
  const invalidated = registry.applyAssessment(record, schemaChanged, schemaAssessment);
  assert.equal(invalidated.lifecycle, 'invalidated');
  assert.equal(invalidated.invalidationReason, 'MONID_DRIFT_SCHEMA');
  assert.equal(registry.get('exa', '/search')?.lifecycle, 'invalidated');

  // A fresh registry: metadata-only drift keeps the record qualified and refreshes digests.
  const registry2 = new MonidEndpointRegistry();
  const record2 = registry2.qualify(inspected, qualifyInput(inspected));
  const metadataChanged = structuredClone(inspected);
  metadataChanged.metadataDigest = D('e');
  const metadataAssessment = registry2.assess(record2, metadataChanged, NOW);
  const refreshed = registry2.applyAssessment(record2, metadataChanged, metadataAssessment);
  assert.equal(refreshed.lifecycle, 'qualified');
  assert.equal(refreshed.inspectedMetadataDigest, D('e'));
});

test('admitProposal is fail closed and retainInFlight keeps the admitted snapshot', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  const registry = trustedRegistry(receipt);
  const independent = qualifyInput(inspected, { reviewReceipt: receipt });
  const record = registry.qualify(inspected, independent);
  assert.deepEqual(registry.admitProposal(record, 'route-exa-search-01'), { admitted: true });
  assert.equal(registry.admitProposal(record, 'route-other').admitted, false);
  assert.equal(registry.admitProposal(record, 'route-other').reason, 'MONID_PROPOSAL_ROUTE_MISMATCH');

  // Retain before any drift: the admitted snapshot is kept, no risk.
  const original = { runId: '01JGXYZABCDEFGHJKMNPQRSTVW', step: 1 };
  const retained = registry.retainInFlight(record, original);
  assert.equal(retained.original, original);
  assert.equal(retained.metadataSnapshot.schemaDigest, record.schemaDigest);
  assert.equal(retained.unpinnedUpstreamChangeRisk, false);

  const schemaChanged = structuredClone(inspected);
  schemaChanged.schemaDigest = D('e');
  const invalidated = registry.applyAssessment(record, schemaChanged, registry.assess(record, schemaChanged, NOW));
  assert.equal(registry.admitProposal(invalidated, 'route-exa-search-01').admitted, false);
  // Regression (Slopbot review on PR #1282): the ORIGINAL record object,
  // returned before the invalidation, must not admit afterwards — admission
  // resolves against the registry's stored record, not the caller's copy.
  const staleRetry = registry.admitProposal(record, 'route-exa-search-01');
  assert.equal(staleRetry.admitted, false);
  assert.equal(staleRetry.reason, 'MONID_DRIFT_SCHEMA');
  // A record the registry never stored cannot admit either.
  assert.deepEqual(new MonidEndpointRegistry().admitProposal(record, 'route-exa-search-01'), {
    admitted: false,
    reason: 'MONID_PROPOSAL_NOT_QUALIFIED',
  });

  // Regression (fritzyy review on PR #1282): the STALE pre-invalidation
  // copy must report the risk after invalidation — the risk resolves
  // against the stored record, not the caller's copy. The snapshot itself
  // stays the admitted one.
  const retainedStale = registry.retainInFlight(record, original);
  assert.equal(retainedStale.unpinnedUpstreamChangeRisk, true);
  assert.equal(retainedStale.metadataSnapshot.schemaDigest, record.schemaDigest);
  const retainedAfterDrift = registry.retainInFlight(invalidated, original);
  assert.equal(retainedAfterDrift.unpinnedUpstreamChangeRisk, true);
  assert.equal(retainedAfterDrift.metadataSnapshot.schemaDigest, record.schemaDigest);

  const immutable = registry.qualify(inspected, qualifyInput(inspected, { requiresRemoteImmutability: true }));
  assert.equal(registry.admitProposal(immutable, 'route-exa-search-01').reason, 'MONID_PROPOSAL_REMOTE_IMMUTABILITY_REQUIRED');
});

test('serialize and parse round-trip; tampered record ids are rejected', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));
  const parsed = MonidEndpointRegistry.parse(registry.serialize());
  assert.equal(parsed.get('exa', '/search')?.recordId, record.recordId);
  assert.equal(parsed.get('exa', '/search')?.lifecycle, 'qualified');

  const tampered = JSON.parse(registry.serialize()) as Array<Record<string, unknown>>;
  tampered[0]['recordId'] = 'rec-other-endpoint';
  assert.throws(() => MonidEndpointRegistry.parse(JSON.stringify(tampered)), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_INVALID');
  // Restoring through the constructor is the same restore path as parse:
  // a record whose id is not derived from its provider/endpoint must be
  // refused there too, or get() can never find it, two records for one
  // endpoint can coexist under different ids, and serialize() emits JSON
  // that parse() itself rejects.
  assert.throws(
    () => new MonidEndpointRegistry(undefined, [{ ...record, recordId: 'rec-other-endpoint' }]),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_INVALID',
  );
  assert.throws(() => MonidEndpointRegistry.parse('not json'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_INVALID');
  assert.throws(() => MonidEndpointRegistry.parse('{}'), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_INVALID');

  // Duplicate object keys: JSON.parse keeps only the last, so a restored
  // record naming "lifecycle" twice would validate as the second value
  // while a reader that keeps the first sees a retired endpoint. The
  // escaped spelling of the same key is the same duplicate, and a nested
  // duplicate billing ceiling is refused the same way.
  const serialized = registry.serialize();
  const duplicateLifecycle = serialized.replace(
    '"lifecycle": "qualified"',
    '"lifecycle": "retired", "lifecycl\\u0065": "qualified"',
  );
  assert.notEqual(duplicateLifecycle, serialized);
  assert.throws(() => MonidEndpointRegistry.parse(duplicateLifecycle), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_INVALID');
  const duplicateCeiling = serialized.replace(
    /"maxCostMinor": "(\d+)"/,
    '"maxCostMinor": "1", "maxCostMinor": "$1"',
  );
  assert.notEqual(duplicateCeiling, serialized);
  assert.throws(() => MonidEndpointRegistry.parse(duplicateCeiling), (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_INVALID');
});

test('re-qualification supersedes the previous record', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const first = registry.qualify(inspected, qualifyInput(inspected));
  const second = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { reviewer: 'reviewer-02', receiptId: 'q-rec-exa-search-02' }) }));
  assert.equal(second.supersedes, sha256Digest(canonicalJson(first)));
  assert.equal(second.qualificationReceipt.reviewer, 'reviewer-02');
  assert.equal(registry.list().length, 1);
});

test('unverified independent receipts never qualify (gl4sspr1sm re-review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const expectUnverified = (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_REVIEW_UNVERIFIED';
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  // No verifier wired: real admission is held and the receipt is refused
  // outright — a claim of independence is not verification.
  assert.throws(() => new MonidEndpointRegistry().qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt })), expectUnverified);
  // A verifier that trusts a different receipt does not verify this one,
  // even though every binding matches the inspected endpoint.
  const otherReceipt = reviewReceiptFor(inspected, { kind: 'independent', receiptId: 'q-rec-someone-else' });
  assert.throws(
    () => trustedRegistry(otherReceipt).qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt })),
    expectUnverified,
  );
  // A verifier entry whose billing bound differs from the receipt does not
  // verify it either.
  const wrongBound = reviewReceiptFor(inspected, { kind: 'independent', maxCostMinor: '5000' });
  assert.throws(
    () => trustedRegistry(wrongBound).qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt })),
    expectUnverified,
  );
  // The exact receipt, confirmed by a trusted verifier, qualifies and admits.
  const verifyingRegistry = trustedRegistry(receipt);
  const record = verifyingRegistry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));
  assert.equal(record.qualificationReceipt.kind, 'independent');
  assert.deepEqual(verifyingRegistry.admitProposal(record, 'route-exa-search-01'), { admitted: true });
  // A fixture receipt still qualifies without any verifier — it is
  // test-generated by definition — but it can never admit a real call.
  const fixtureRegistry = new MonidEndpointRegistry();
  const fixtureRecord = fixtureRegistry.qualify(inspected, qualifyInput(inspected));
  assert.equal(fixtureRecord.qualificationReceipt.kind, 'fixture');
  assert.deepEqual(fixtureRegistry.admitProposal(fixtureRecord, 'route-exa-search-01'), {
    admitted: false,
    reason: 'MONID_PROPOSAL_FIXTURE_ONLY',
  });
});

test('restore refuses unverified independent records (gl4sspr1sm re-review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  const registry = trustedRegistry(receipt);
  const record = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));
  const serialized = registry.serialize();
  const expectUnverified = (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_REVIEW_UNVERIFIED';
  // Restoring without a verifier refuses the independent record: a
  // serialized record cannot smuggle an unverified review back in.
  assert.throws(() => MonidEndpointRegistry.parse(serialized), expectUnverified);
  // Restoring with the same trusted verifier restores it and it admits.
  const restored = MonidEndpointRegistry.parse(serialized, MONID_ADAPTER_REVISION, { reviewVerifier: verifierFor(receipt) });
  assert.equal(restored.get('exa', '/search')?.recordId, record.recordId);
  assert.deepEqual(restored.admitProposal(record, 'route-exa-search-01'), { admitted: true });
  // A fixture record restores without a verifier and still never admits.
  const fixtureRegistry = new MonidEndpointRegistry();
  const fixtureRecord = fixtureRegistry.qualify(inspected, qualifyInput(inspected));
  const fixtureRestored = MonidEndpointRegistry.parse(fixtureRegistry.serialize());
  assert.equal(fixtureRestored.get('exa', '/search')?.recordId, fixtureRecord.recordId);
  assert.deepEqual(fixtureRestored.admitProposal(fixtureRecord, 'route-exa-search-01'), {
    admitted: false,
    reason: 'MONID_PROPOSAL_FIXTURE_ONLY',
  });
});

test('restore binds the receipt to the enclosing record (gl4sspr1sm re-review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  const registry = trustedRegistry(receipt);
  const record = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));
  const expectMismatch = (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_RECEIPT_MISMATCH';
  const tamperedWith = (mutate: (parsed: Array<Record<string, unknown>>) => void) => {
    const parsed = JSON.parse(registry.serialize()) as Array<Record<string, unknown>>;
    mutate(parsed);
    return JSON.stringify(parsed);
  };
  const restore = (text: string) =>
    MonidEndpointRegistry.parse(text, MONID_ADAPTER_REVISION, { reviewVerifier: verifierFor(receipt) });
  // A valid trusted receipt transplanted into a record with a different
  // billing ceiling, schema digest, adapter revision or reviewed metadata
  // digest must fail closed at restore — the receipt was verified in
  // isolation, but it authorizes none of those records.
  assert.throws(
    () =>
      restore(
        tamperedWith((parsed) => {
          (parsed[0]['billingBounds'] as Record<string, unknown>)['maxCostMinor'] = '5000';
        }),
      ),
    expectMismatch,
  );
  assert.throws(
    () => restore(tamperedWith((parsed) => { parsed[0]['schemaDigest'] = D('e'); })),
    expectMismatch,
  );
  assert.throws(
    () => restore(tamperedWith((parsed) => { parsed[0]['adapterRevision'] = D('e'); })),
    expectMismatch,
  );
  assert.throws(
    () => restore(tamperedWith((parsed) => { parsed[0]['reviewedMetadataDigest'] = D('e'); })),
    expectMismatch,
  );
  // A metadata-only refresh moves the latest observation but keeps the
  // reviewed evidence: the refreshed record still restores and admits.
  const metadataChanged = structuredClone(inspected);
  metadataChanged.metadataDigest = D('e');
  const refreshed = registry.applyAssessment(record, metadataChanged, registry.assess(record, metadataChanged, NOW));
  assert.equal(refreshed.lifecycle, 'qualified');
  assert.equal(refreshed.inspectedMetadataDigest, D('e'));
  assert.equal(refreshed.reviewedMetadataDigest, inspected.metadataDigest);
  const refreshedRegistry = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [refreshed], {
    reviewVerifier: verifierFor(receipt),
  });
  assert.equal(refreshedRegistry.get('exa', '/search')?.recordId, record.recordId);
  assert.deepEqual(refreshedRegistry.admitProposal(refreshed, 'route-exa-search-01'), { admitted: true });
});

test('drift report states what can and cannot be pinned', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));
  const priceChanged = structuredClone(inspected);
  priceChanged.price = { ...priceChanged.price, amountMinor: '20000' };
  const assessment = registry.assess(record, priceChanged, NOW);
  assert.match(assessment.report, /exa\/search/);
  assert.match(assessment.report, /Drift: price/);
  assert.match(assessment.report, /NOT pinned: the remote hosted revision/);
  assert.match(assessment.report, /never instructions/);
});

test('qualify requires a verified review receipt (gl4sspr1sm review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const expectMismatch = (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_RECEIPT_MISMATCH';
  const expectInvalid = (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_REVIEW_INVALID';
  // A receipt for a different adapter revision, endpoint, digests or billing
  // bound is refused — a label is not proof of what was reviewed.
  assert.throws(
    () => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { adapterRevision: D('e') }) })),
    expectMismatch,
  );
  assert.throws(
    () => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { providerId: 'other' }) })),
    expectMismatch,
  );
  assert.throws(
    () => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { endpointId: '/other' }) })),
    expectMismatch,
  );
  assert.throws(
    () => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { schemaDigest: D('e') }) })),
    expectMismatch,
  );
  assert.throws(
    () => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { inspectedMetadataDigest: D('e') }) })),
    expectMismatch,
  );
  assert.throws(
    () => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { maxCostMinor: '5000' }) })),
    expectMismatch,
  );
  // Self-review and a missing receipt are refused outright.
  assert.throws(
    () => registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: reviewReceiptFor(inspected, { reviewer: 'adapter' }) })),
    expectInvalid,
  );
  assert.throws(
    () => registry.qualify(inspected, { ...qualifyInput(inspected), reviewReceipt: undefined as never }),
    expectInvalid,
  );
  assert.equal(registry.list().length, 0);
});

test('fixture receipts qualify but never admit (gl4sspr1sm review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const independentReceipt = reviewReceiptFor(inspected, { kind: 'independent', receiptId: 'q-rec-exa-search-02' });
  const registry = trustedRegistry(independentReceipt);
  // The documented Exa record is fixture-only: it qualifies for drift
  // coverage, but it can never admit a real call.
  const fixtureRecord = registry.qualify(inspected, qualifyInput(inspected));
  assert.equal(fixtureRecord.qualificationReceipt.kind, 'fixture');
  assert.deepEqual(registry.admitProposal(fixtureRecord, 'route-exa-search-01'), {
    admitted: false,
    reason: 'MONID_PROPOSAL_FIXTURE_ONLY',
  });
  // The same inspection with an independent receipt admits.
  const independent = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: independentReceipt }));
  assert.equal(independent.qualificationReceipt.kind, 'independent');
  assert.deepEqual(registry.admitProposal(independent, 'route-exa-search-01'), { admitted: true });
});

test('registry returns detached copies (gl4sspr1sm review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  const registry = trustedRegistry(receipt);
  const record = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));
  // Editing a returned record must not change stored qualification or
  // billing state: qualify/get/list/applyAssessment all return copies.
  const returned = registry.get('exa', '/search');
  assert.ok(returned);
  returned.lifecycle = 'invalidated';
  returned.billingBounds.maxCostMinor = '1';
  returned.qualificationReceipt.reviewer = 'mallory';
  const stored = registry.get('exa', '/search');
  assert.equal(stored?.lifecycle, 'qualified');
  assert.equal(stored?.billingBounds.maxCostMinor, '10000');
  assert.equal(stored?.qualificationReceipt.reviewer, 'reviewer-01');
  // The pristine record still admits against the stored identity, but the
  // mutated copy no longer matches the stored reviewed identity (billing
  // bound + receipt), so admission fails closed for it.
  assert.deepEqual(registry.admitProposal(record, 'route-exa-search-01'), { admitted: true });
  assert.deepEqual(registry.admitProposal(returned, 'route-exa-search-01'), {
    admitted: false,
    reason: 'MONID_PROPOSAL_SUPERSEDED',
  });

  const listed = registry.list();
  listed[0].lifecycle = 'retired';
  assert.equal(registry.get('exa', '/search')?.lifecycle, 'qualified');

  const schemaChanged = structuredClone(inspected);
  schemaChanged.schemaDigest = D('e');
  const applied = registry.applyAssessment(record, schemaChanged, registry.assess(record, schemaChanged, NOW));
  applied.lifecycle = 'qualified';
  assert.equal(registry.get('exa', '/search')?.lifecycle, 'invalidated');
});

test('record ids do not collide for similar endpoints (fritzyy review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  // Under the old slug scheme both of these mapped to `a-b`.
  const dash = structuredClone(inspected);
  dash.endpointId = '/a-b';
  const slash = structuredClone(inspected);
  slash.endpointId = '/a/b';
  const recordDash = registry.qualify(
    dash,
    qualifyInput(dash, { route: route({ endpointId: '/a-b', routeId: 'route-a-b' }) }),
  );
  const recordSlash = registry.qualify(
    slash,
    qualifyInput(slash, { route: route({ endpointId: '/a/b', routeId: 'route-a-slash-b' }) }),
  );
  assert.notEqual(recordDash.recordId, recordSlash.recordId);
  assert.equal(registry.get('exa', '/a-b')?.routeId, 'route-a-b');
  assert.equal(registry.get('exa', '/a/b')?.routeId, 'route-a-slash-b');
  // Long pairs differing only past the old 199-char truncation also differ.
  const longA = structuredClone(inspected);
  longA.endpointId = `/${'a'.repeat(150)}`;
  const longB = structuredClone(inspected);
  longB.endpointId = `/${'a'.repeat(149)}b`;
  const recordLongA = registry.qualify(
    longA,
    qualifyInput(longA, { route: route({ endpointId: longA.endpointId, routeId: 'route-long-a' }) }),
  );
  const recordLongB = registry.qualify(
    longB,
    qualifyInput(longB, { route: route({ endpointId: longB.endpointId, routeId: 'route-long-b' }) }),
  );
  assert.notEqual(recordLongA.recordId, recordLongB.recordId);
  assert.equal(registry.get('exa', longA.endpointId)?.routeId, 'route-long-a');
  assert.equal(registry.get('exa', longB.endpointId)?.routeId, 'route-long-b');
});

test('addValidated rejects a duplicate id for a different endpoint (fritzyy review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  const registry = trustedRegistry(receipt);
  const record = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));
  const forged = structuredClone(record);
  forged.providerId = 'other';
  assert.throws(
    () => new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [record, forged], { reviewVerifier: verifierFor(receipt) }),
    (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_INVALID',
  );
});

test('retainInFlight on a record the registry never stored reports risk', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  const registry = trustedRegistry(receipt);
  const record = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));
  const retained = new MonidEndpointRegistry().retainInFlight(record, { runId: '01JGXYZABCDEFGHJKMNPQRSTVW' });
  assert.equal(retained.unpinnedUpstreamChangeRisk, true);
  assert.equal(retained.metadataSnapshot.schemaDigest, record.schemaDigest);
});

test('retainInFlight reports drift for the original after a metadata refresh (gl4sspr1sm review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));
  const original = { runId: '01JGXYZABCDEFGHJKMNPQRSTVW', step: 1 };

  // Admitted under the original qualification identity: no drift yet.
  assert.equal(registry.retainInFlight(record, original).unpinnedUpstreamChangeRisk, false);

  // Assess metadata drift and refresh: the record stays qualified and the
  // latest observation moves, but the original qualification identity
  // (the reviewed evidence) is retained through the refresh.
  const metadataChanged = structuredClone(inspected);
  metadataChanged.metadataDigest = D('e');
  const assessment = registry.assess(record, metadataChanged, NOW);
  assert.equal(assessment.drift, 'metadata');
  const refreshed = registry.applyAssessment(record, metadataChanged, assessment);
  assert.equal(refreshed.lifecycle, 'qualified');
  assert.equal(refreshed.inspectedMetadataDigest, D('e'));
  assert.equal(refreshed.reviewedMetadataDigest, record.reviewedMetadataDigest);

  // Regression: the in-flight original was admitted under the ORIGINAL
  // identity, so the refresh must not erase the drift for it — the
  // retained snapshot stays the admitted one and the risk is reported.
  const retainedOriginal = registry.retainInFlight(record, original);
  assert.equal(retainedOriginal.unpinnedUpstreamChangeRisk, true);
  assert.equal(retainedOriginal.metadataSnapshot.inspectedMetadataDigest, record.inspectedMetadataDigest);
  assert.equal(retainedOriginal.metadataSnapshot.schemaDigest, record.schemaDigest);

  // A check against the refreshed identity itself reports no drift: the
  // risk is about the original identity, not a blanket post-refresh flag.
  assert.equal(registry.retainInFlight(refreshed, original).unpinnedUpstreamChangeRisk, false);
});

test('a superseded record cannot admit after a replacement qualification (gl4sspr1sm + kathrinaa-irene reviews on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  // Replacement inspection: same route, different schema + metadata digests,
  // approved under a different receipt. The record id is reused.
  const replacementInspected = structuredClone(inspected);
  replacementInspected.schemaDigest = D('c');
  replacementInspected.metadataDigest = D('d');
  const replacementReceipt = reviewReceiptFor(replacementInspected, {
    kind: 'independent',
    receiptId: 'q-rec-exa-search-02',
  });
  const registry = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], {
    reviewVerifier: verifierFor(receipt, replacementReceipt),
  });
  const record = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));
  assert.deepEqual(registry.admitProposal(record, 'route-exa-search-01'), { admitted: true });

  // Schema drift invalidates the original qualification...
  const invalidated = registry.applyAssessment(
    record,
    replacementInspected,
    registry.assess(record, replacementInspected, NOW),
  );
  assert.equal(invalidated.lifecycle, 'invalidated');

  // ...and the replacement is qualified under the same record id.
  const replacement = registry.qualify(
    replacementInspected,
    qualifyInput(replacementInspected, { reviewReceipt: replacementReceipt }),
  );
  assert.equal(replacement.recordId, record.recordId);
  assert.deepEqual(registry.admitProposal(replacement, 'route-exa-search-01'), { admitted: true });

  // Regression: presenting the OLD (superseded) record object must not
  // admit — admission binds to the stored reviewed identity.
  const stale = registry.admitProposal(record, 'route-exa-search-01');
  assert.equal(stale.admitted, false);
  assert.equal(stale.reason, 'MONID_PROPOSAL_SUPERSEDED');
  assert.equal(registry.retainInFlight(record, { runId: 'x' }).unpinnedUpstreamChangeRisk, true);
});

test('a record restored under a new adapter revision cannot admit before reassessment (gl4sspr1sm review on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  const registry = trustedRegistry(receipt);
  const record = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));
  assert.deepEqual(registry.admitProposal(record, 'route-exa-search-01'), { admitted: true });

  // Restore the serialized record into a registry running a NEW local
  // adapter revision, before any explicit reassessment.
  const restored = MonidEndpointRegistry.parse(registry.serialize(), D('e'), {
    reviewVerifier: verifierFor(receipt),
  });
  const admission = restored.admitProposal(record, 'route-exa-search-01');
  assert.equal(admission.admitted, false);
  assert.equal(admission.reason, 'MONID_PROPOSAL_ADAPTER_REVISION_MISMATCH');
  assert.equal(restored.retainInFlight(record, { runId: 'x' }).unpinnedUpstreamChangeRisk, true);
});

test('an endpoint past its sunset cannot qualify as admissible or admit (gl4sspr1sm + kathrinaa-irene reviews on PR #1282)', async () => {
  const inspected = await inspectedExa();
  const sunset = structuredClone(inspected);
  sunset.deprecation = {
    target: 'exa#/search',
    message: 'Replaced by /v2-search.',
    deprecatedAt: '2026-10-01T00:00:00.000Z',
    sunsetAt: '2026-11-01T00:00:00.000Z',
    query: 'search the web',
  };
  const receipt = reviewReceiptFor(sunset, { kind: 'independent' });

  // Fresh qualification AFTER the sunset (fixed clock): the record is
  // retired on creation and cannot admit before any assess cycle.
  const afterSunset = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], {
    reviewVerifier: verifierFor(receipt),
    now: () => NOW,
  });
  const retired = afterSunset.qualify(sunset, qualifyInput(sunset, { reviewReceipt: receipt }));
  assert.equal(retired.lifecycle, 'retired');
  assert.deepEqual(afterSunset.admitProposal(retired, 'route-exa-search-01'), {
    admitted: false,
    reason: 'MONID_PROPOSAL_ROUTE_RETIRED',
  });

  // Qualified BEFORE the sunset, admitted then; once the clock passes the
  // sunset, admission is refused even without an assess/apply cycle.
  let clock = Date.parse('2026-10-15T00:00:00.000Z');
  const beforeSunset = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], {
    reviewVerifier: verifierFor(receipt),
    now: () => clock,
  });
  const record = beforeSunset.qualify(sunset, qualifyInput(sunset, { reviewReceipt: receipt }));
  assert.equal(record.lifecycle, 'qualified');
  assert.deepEqual(beforeSunset.admitProposal(record, 'route-exa-search-01'), { admitted: true });
  clock = NOW;
  assert.deepEqual(beforeSunset.admitProposal(record, 'route-exa-search-01'), {
    admitted: false,
    reason: 'MONID_PROPOSAL_ROUTE_RETIRED',
  });
  assert.equal(beforeSunset.retainInFlight(record, { runId: 'x' }).unpinnedUpstreamChangeRisk, true);
});

test('a sunsetAt Date.parse cannot read is refused, not qualified past its sunset', async () => {
  const inspected = await inspectedExa();
  // valibot isoTimestamp admits these offset spellings, but Date.parse
  // returns NaN for them, so the retirement comparisons in qualify /
  // admitProposal would read a past sunset as not-yet-passed (fail-open).
  // The sibling schemas in contracts.ts / monid-contracts.ts already
  // refuse unreadable timestamps; the adapter and registry must too.
  for (const sunsetAt of ['2026-11-01T00:00:00+00', '2026-11-01T00:00:00 +00:00']) {
    assert.ok(Number.isNaN(Date.parse(sunsetAt)), `${sunsetAt} is unreadable by Date.parse`);
    const sunset = structuredClone(inspected);
    sunset.deprecation = {
      target: 'exa#/search',
      message: 'Replaced by /v2-search.',
      deprecatedAt: '2026-10-01T00:00:00.000Z',
      sunsetAt,
      query: 'search the web',
    };
    const receipt = reviewReceiptFor(sunset, { kind: 'independent' });
    const registry = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], {
      reviewVerifier: verifierFor(receipt),
      now: () => NOW,
    });
    assert.throws(
      () => registry.qualify(sunset, qualifyInput(sunset, { reviewReceipt: receipt })),
      /INVALID_MONID_TIMESTAMP/,
      `sunsetAt ${sunsetAt} must be refused`,
    );
  }
  // Readable spellings of the same past sunset still parse and retire.
  for (const sunsetAt of ['2026-11-01T00:00:00+0000', '2026-11-01T00:00:00.000Z']) {
    const sunset = structuredClone(inspected);
    sunset.deprecation = {
      target: 'exa#/search',
      message: 'Replaced by /v2-search.',
      deprecatedAt: '2026-10-01T00:00:00.000Z',
      sunsetAt,
      query: 'search the web',
    };
    const receipt = reviewReceiptFor(sunset, { kind: 'independent' });
    const registry = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], {
      reviewVerifier: verifierFor(receipt),
      now: () => NOW,
    });
    const record = registry.qualify(sunset, qualifyInput(sunset, { reviewReceipt: receipt }));
    assert.equal(record.lifecycle, 'retired', `sunsetAt ${sunsetAt} retires`);
    assert.equal(registry.admitProposal(record, 'route-exa-search-01').admitted, false);
  }
});

test('applyAssessment refuses a stale assessment after re-qualification under the same record id', async () => {
  const inspected = await inspectedExa();
  const receipt = reviewReceiptFor(inspected, { kind: 'independent' });
  const replacementInspected = structuredClone(inspected);
  replacementInspected.schemaDigest = D('c');
  replacementInspected.metadataDigest = D('d');
  const replacementReceipt = reviewReceiptFor(replacementInspected, {
    kind: 'independent',
    receiptId: 'q-rec-exa-search-02',
  });
  const registry = new MonidEndpointRegistry(MONID_ADAPTER_REVISION, [], {
    reviewVerifier: verifierFor(receipt, replacementReceipt),
  });
  const record = registry.qualify(inspected, qualifyInput(inspected, { reviewReceipt: receipt }));

  // Drift is assessed against the original qualification, applied, and the
  // replacement is then qualified under the same record id.
  const staleAssessment = registry.assess(record, replacementInspected, NOW);
  assert.equal(staleAssessment.drift, 'schema');
  registry.applyAssessment(record, replacementInspected, staleAssessment);
  const replacement = registry.qualify(
    replacementInspected,
    qualifyInput(replacementInspected, { reviewReceipt: replacementReceipt }),
  );
  assert.equal(replacement.recordId, record.recordId);
  assert.deepEqual(registry.admitProposal(replacement, 'route-exa-search-01'), { admitted: true });

  // Re-applying the stale assessment (for example a retried assess/apply
  // cycle that raced the re-qualification) must not invalidate the
  // replacement: the assessment was computed against a superseded record.
  const expectMismatch = (error: unknown) =>
    error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_MISMATCH';
  assert.throws(() => registry.applyAssessment(record, replacementInspected, staleAssessment), expectMismatch);
  assert.equal(registry.get('exa', '/search')?.lifecycle, 'qualified');
  assert.deepEqual(registry.admitProposal(replacement, 'route-exa-search-01'), { admitted: true });

  // An assessment naming a different record, or a fresh inspection of a
  // different endpoint, is likewise not bound to the stored record.
  const metadataChanged = structuredClone(replacementInspected);
  metadataChanged.metadataDigest = D('e');
  const metadataAssessment = registry.assess(replacement, metadataChanged, NOW);
  assert.throws(
    () => registry.applyAssessment(replacement, metadataChanged, { ...metadataAssessment, recordId: 'rec-other' }),
    expectMismatch,
  );
  const otherEndpoint = structuredClone(metadataChanged);
  otherEndpoint.endpointId = '/other';
  assert.throws(() => registry.applyAssessment(replacement, otherEndpoint, metadataAssessment), expectMismatch);
  assert.equal(registry.get('exa', '/search')?.inspectedMetadataDigest, replacementInspected.metadataDigest);

  // The correctly bound assessment still applies.
  const refreshed = registry.applyAssessment(replacement, metadataChanged, metadataAssessment);
  assert.equal(refreshed.lifecycle, 'qualified');
  assert.equal(refreshed.inspectedMetadataDigest, D('e'));
});

test('applyAssessment refuses an assessment computed against a different fresh inspection', async () => {
  const inspected = await inspectedExa();
  const registry = new MonidEndpointRegistry();
  const record = registry.qualify(inspected, qualifyInput(inspected));
  const expectMismatch = (error: unknown) =>
    error instanceof MonidAdapterError && error.code === 'MONID_REGISTRY_MISMATCH';

  // A metadata-only assessment paired with a later schema-drifted inspection
  // of the same endpoint must not refresh the record past the schema drift:
  // the assessment was never computed against this fresh inspection.
  const metadataChanged = structuredClone(inspected);
  metadataChanged.metadataDigest = D('e');
  const metadataAssessment = registry.assess(record, metadataChanged, NOW);
  assert.equal(metadataAssessment.drift, 'metadata');
  const schemaChanged = structuredClone(inspected);
  schemaChanged.schemaDigest = D('f');
  assert.throws(() => registry.applyAssessment(record, schemaChanged, metadataAssessment), expectMismatch);
  assert.equal(registry.get('exa', '/search')?.lifecycle, 'qualified');
  assert.equal(registry.get('exa', '/search')?.inspectedMetadataDigest, inspected.metadataDigest);

  // The reverse swap is refused too: a schema assessment must not invalidate
  // the record when the fresh inspection paired with it only moved metadata.
  const schemaAssessment = registry.assess(record, schemaChanged, NOW);
  assert.equal(schemaAssessment.drift, 'schema');
  assert.throws(() => registry.applyAssessment(record, metadataChanged, schemaAssessment), expectMismatch);
  assert.equal(registry.get('exa', '/search')?.lifecycle, 'qualified');

  // A metadata assessment for one digest does not refresh to another digest.
  const otherMetadata = structuredClone(inspected);
  otherMetadata.metadataDigest = D('9');
  assert.throws(() => registry.applyAssessment(record, otherMetadata, metadataAssessment), expectMismatch);
  assert.equal(registry.get('exa', '/search')?.inspectedMetadataDigest, inspected.metadataDigest);

  // The correctly paired assessment still applies.
  const refreshed = registry.applyAssessment(record, metadataChanged, metadataAssessment);
  assert.equal(refreshed.lifecycle, 'qualified');
  assert.equal(refreshed.inspectedMetadataDigest, D('e'));
});
