import { describe, expect, it, vi } from 'vitest';
import { createEconomyReadOnlyService, type EconomyReadOnlyConnection } from '../src/economy/read-only-service.js';

function makeService() {
  const getGenesisHash = vi.fn(async () => 'FIXTURE_GENESIS');
  const getSignatureStatuses = vi.fn(async () => ({ value: [{ confirmationStatus: 'finalized', err: null, slot: 50 }] }));
  const getTransaction = vi.fn(async () => null);
  const getMultipleAccountsInfoAndContext = vi.fn(async () => ({ context: { slot: 50 }, value: [null, null, null, null] }));
  const connection = {
    getGenesisHash,
    getSignatureStatuses,
    getTransaction,
    getMultipleAccountsInfoAndContext,
  } as unknown as EconomyReadOnlyConnection;
  return {
    service: createEconomyReadOnlyService(connection, { devnet: 'FIXTURE_GENESIS' }),
    getGenesisHash,
  };
}

describe('createEconomyReadOnlyService stream and URL boundary guards', () => {
  it('aborts and cancels stream immediately on first non-Uint8Array chunk instead of letting length become NaN', async () => {
    const { service, getGenesisHash } = makeService();
    let reads = 0;
    let cancelCalled = false;
    const req = {
      method: 'POST',
      url: 'https://fixture.internal/economy/genesis',
      body: {
        getReader() {
          return {
            async read() {
              reads++;
              if (reads > 5) return { done: true, value: undefined };
              return { done: false, value: 'not-a-uint8array' };
            },
            async cancel() {
              cancelCalled = true;
            },
            releaseLock() {},
          };
        },
      },
    } as unknown as Request;

    const res = await service.fetch(req);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
    expect(reads).toBe(1);
    expect(cancelCalled).toBe(true);
    expect(getGenesisHash).not.toHaveBeenCalled();
  });

  it('returns bounded 404 NOT_FOUND instead of throwing raw TypeError on malformed request URL', async () => {
    const { service, getGenesisHash } = makeService();
    for (const badReq of [
      null,
      { method: 'POST', url: '' },
      { method: 'POST', url: 'not-a-valid-url' },
    ]) {
      const res = await service.fetch(badReq as unknown as Request);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND' } });
    }
    expect(getGenesisHash).not.toHaveBeenCalled();
  });
});
