import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import {
  MonidAdapterError,
  MonidHttpAdapter,
  type MonidHttpRequest,
  type MonidHttpResponse,
  type MonidTransport,
} from '../src/monid-http-adapter.ts';

const fixturesPath = fileURLToPath(new NodeURL('./fixtures/monid-http-fixtures.json', import.meta.url));
const corpus = JSON.parse(readFileSync(fixturesPath, 'utf8')) as {
  fixtures: Array<{
    name: string;
    response: { status: number; headers?: Record<string, string>; body: unknown };
  }>;
};

function fixture(name: string) {
  const found = corpus.fixtures.find((entry) => entry.name === name);
  assert.ok(found, `fixture ${name} exists`);
  return found;
}

/** Fake transport serving one fixture body under an overridden HTTP status. */
function transportWithStatus(name: string, status: number): MonidTransport {
  const fx = fixture(name);
  return async (_request: MonidHttpRequest): Promise<MonidHttpResponse> => ({
    status,
    headers: fx.response.headers ?? {},
    text: JSON.stringify(fx.response.body),
  });
}

function rejectsWith(code: string, httpStatus: number) {
  return (error: unknown) =>
    error instanceof MonidAdapterError && error.code === code && error.httpStatus === httpStatus;
}

test('discover refuses a valid body served under an HTTP error status', async () => {
  for (const [status, code] of [
    [401, 'MONID_UNAUTHORIZED'],
    [403, 'MONID_FORBIDDEN'],
    [500, 'MONID_TRANSPORT_ERROR'],
    [503, 'MONID_TRANSPORT_ERROR'],
  ] as const) {
    const adapter = new MonidHttpAdapter(transportWithStatus('discover-exa-search', status));
    await assert.rejects(() => adapter.discover({ q: 'search', limit: 5 }), rejectsWith(code, status));
  }
});

test('inspect refuses a valid body served under an HTTP error status', async () => {
  for (const [status, code] of [
    [401, 'MONID_UNAUTHORIZED'],
    [403, 'MONID_FORBIDDEN'],
    [500, 'MONID_TRANSPORT_ERROR'],
    [502, 'MONID_TRANSPORT_ERROR'],
  ] as const) {
    const adapter = new MonidHttpAdapter(transportWithStatus('inspect-exa-search', status));
    await assert.rejects(() => adapter.inspect('exa', '/search'), rejectsWith(code, status));
  }
});

test('discover and inspect still accept HTTP 200 metadata', async () => {
  const discover = new MonidHttpAdapter(transportWithStatus('discover-exa-search', 200));
  const found = await discover.discover({ q: 'search', limit: 5 });
  assert.equal(found.cards.length, 2);
  const inspect = new MonidHttpAdapter(transportWithStatus('inspect-exa-search', 200));
  const endpoint = await inspect.inspect('exa', '/search');
  assert.equal(endpoint.providerId, 'exa');
  assert.equal(endpoint.endpointId, '/search');
});
