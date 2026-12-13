import { describe, expect, it, vi } from 'vitest';
import { createEconomyReadOnlyService, type EconomyReadOnlyConnection } from '../src/economy/read-only-service.js';

const GENESIS = 'FIXTURE_GENESIS';

function fixture() {
  const getGenesisHash = vi.fn(async () => GENESIS);
  const connection = {
    getGenesisHash,
    getSignatureStatuses: vi.fn(async () => ({ value: [null] })),
    getTransaction: vi.fn(async () => null),
    getMultipleAccountsInfoAndContext: vi.fn(async () => ({ context: { slot: 50 }, value: [null, null, null, null] })),
  } as unknown as EconomyReadOnlyConnection;
  return { service: createEconomyReadOnlyService(connection, { devnet: GENESIS }), getGenesisHash };
}

function labelledRequest(headers: Record<string, string>): Request {
  return new Request('https://fixture.internal/economy/genesis', {
    method: 'POST',
    headers,
    body: '{}',
  });
}

describe('createEconomyReadOnlyService media type and content-encoding guards', () => {
  it('refuses a plain JSON body labelled with a content encoding without invoking RPC', async () => {
    const f = fixture();
    const res = await f.service.fetch(labelledRequest({
      'content-type': 'application/json',
      'content-encoding': 'gzip',
    }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
    expect(f.getGenesisHash).not.toHaveBeenCalled();
  });

  it('refuses a body labelled as a non-JSON media type or a non-UTF-8 charset', async () => {
    const f = fixture();
    for (const contentType of [
      'text/plain',
      'application/json; charset=iso-8859-1',
      'application/json; charset=',
      'application/json; charset',
    ]) {
      const res = await f.service.fetch(labelledRequest({ 'content-type': contentType }));
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
    }
    expect(f.getGenesisHash).not.toHaveBeenCalled();
  });

  it('accepts a JSON label spelled in another case with a quoted UTF-8 charset', async () => {
    const f = fixture();
    const res = await f.service.fetch(labelledRequest({
      'content-type': 'Application/JSON; Charset="UTF-8"',
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: GENESIS });
    expect(f.getGenesisHash).toHaveBeenCalledTimes(1);
  });

  it('keeps accepting an unlabelled request from an existing internal caller', async () => {
    const f = fixture();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      },
    });
    const request = {
      url: 'https://fixture.internal/economy/genesis',
      method: 'POST',
      body: stream,
    } as unknown as Request;
    const res = await f.service.fetch(request);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: GENESIS });
  });
});
