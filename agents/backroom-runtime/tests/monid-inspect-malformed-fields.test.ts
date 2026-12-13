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
