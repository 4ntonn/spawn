import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { MonidAdapterError, MonidHttpAdapter, type MonidTransport } from '../src/monid-http-adapter.ts';

const fixturesPath = fileURLToPath(new NodeURL('./fixtures/monid-http-fixtures.json', import.meta.url));
const corpus = JSON.parse(readFileSync(fixturesPath, 'utf8')) as {
  fixtures: Array<{ name: string; response: { status: number; body: Record<string, unknown> } }>;
};
const baseBody = corpus.fixtures.find((entry) => entry.name === 'inspect-exa-search')!.response.body;

function adapterFor(body: Record<string, unknown>): MonidHttpAdapter {
  const transport: MonidTransport = async () => ({ status: 200, headers: {}, text: JSON.stringify(body) });
  return new MonidHttpAdapter(transport);
}

const expectMalformed = (error: unknown) => error instanceof MonidAdapterError && error.code === 'MONID_MALFORMED_RESPONSE';

// A present-but-malformed `input` used to normalize to `{}`: the endpoint
// qualified with schemaDigest = sha256('{}') and no required fields, as if
// its input schema were known to be empty. Unknown is not empty.
test('inspect refuses a present but non-object input instead of treating it as empty', async () => {
  for (const input of ['body-schema', ['body'], null, 42]) {
    await assert.rejects(adapterFor({ ...baseBody, input }).inspect('exa', '/search'), expectMalformed);
  }
  const ok = await adapterFor(structuredClone(baseBody)).inspect('exa', '/search');
  assert.equal(ok.endpointId, '/search');
});

// A present-but-malformed deprecation used to vanish, and a numeric
// sunsetAt was dropped: a retired endpoint normalized as live and could
// qualify instead of retiring.
test('inspect refuses a malformed deprecation instead of dropping it', async () => {
  for (const deprecation of [
    'retired',
    ['retired'],
    { target: 'exa#/search', message: 'Replaced.', sunsetAt: 1_761_955_200_000 },
    { target: 'exa#/search', message: 'Replaced.', deprecatedAt: 1_761_955_200_000 },
    { target: 'exa#/search', message: 'Replaced.', query: 42 },
  ]) {
    await assert.rejects(adapterFor({ ...baseBody, deprecation }).inspect('exa', '/search'), expectMalformed);
  }
  const ok = await adapterFor({
    ...baseBody,
    deprecation: { target: 'exa#/search', message: 'Replaced.', sunsetAt: '2026-11-01T00:00:00.000Z' },
  }).inspect('exa', '/search');
  assert.equal(ok.deprecation?.sunsetAt, '2026-11-01T00:00:00.000Z');
});

// Same unknown-is-not-empty hole one level down (maharanikeyylla review):
// a plain-object `input` whose `body` is present but malformed used to
// normalize to requiredBodyFields: [], qualifying an endpoint whose
// required fields are unknown as if it required none.
test('inspect refuses a malformed input.body / body.required instead of no required fields', async () => {
  for (const input of [
    { body: 'body-schema' },
    { body: ['query'] },
    { body: null },
    { body: { required: 'query' } },
    { body: { required: { query: true } } },
    { body: { required: ['query', 42] } },
    { body: { required: [''] } },
    { body: { required: Array.from({ length: 65 }, (_, i) => `field${i}`) } },
  ]) {
    await assert.rejects(adapterFor({ ...baseBody, input }).inspect('exa', '/search'), expectMalformed);
  }
  // Absent body / absent required keep the no-required-fields reading, and
  // a well-formed required list still parses through.
  const noBody = await adapterFor({ ...baseBody, input: {} }).inspect('exa', '/search');
  assert.deepEqual(noBody.inputSchema.requiredBodyFields, []);
  const ok = await adapterFor({ ...baseBody, input: { body: { required: ['query'] } } }).inspect('exa', '/search');
  assert.deepEqual(ok.inputSchema.requiredBodyFields, ['query']);
});

// The guards above change which inspections are accepted, so the adapter
// revision qualifications bind must move with them (gl4sspr1sm review):
// recompute it by the documented recipe and keep the docs example in sync.
// Records qualified under the previous revision are held for reassessment
// by the registry (monid-endpoint-registry.test.ts).
test('adapter revision is recomputed for this change and documented', async () => {
  const { createHash } = await import('node:crypto');
  const { MONID_ADAPTER_REVISION } = await import('../src/monid-http-adapter.ts');
  const adapter = readFileSync(new NodeURL('../src/monid-http-adapter.ts', import.meta.url));
  const normalized = adapter
    .toString('utf8')
    .replace(/(MONID_ADAPTER_REVISION =\s*\n\s*'sha256:)[0-9a-f]{64}(')/, `$1${'0'.repeat(64)}$2`);
  const fixtures = readFileSync(fixturesPath);
  const contracts = readFileSync(new NodeURL('../src/monid-contracts.ts', import.meta.url));
  const digest = createHash('sha256').update(normalized, 'utf8').update(Buffer.from([0]))
    .update(contracts).update(Buffer.from([0])).update(fixtures).digest('hex');
  assert.equal(MONID_ADAPTER_REVISION, `sha256:${digest}`);
  assert.notEqual(MONID_ADAPTER_REVISION, 'sha256:e4d9975d99203b6805480fc8c51b1e748667e5d1f43a585d939c34078254b7e5');
  const docs = readFileSync(new NodeURL('../../../docs/monid-http-adapter.md', import.meta.url), 'utf8');
  assert.ok(docs.includes(`| Adapter revision | \`${MONID_ADAPTER_REVISION}\` |`));
});
