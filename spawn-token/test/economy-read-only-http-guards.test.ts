import { describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { createEconomyReadOnlyService, type EconomyReadOnlyConnection } from '../src/economy/read-only-service.js';
import type { EconomyBinding } from '../src/economy/types.js';

const mint = new PublicKey(new Uint8Array(32).fill(9));
const creator = new PublicKey(new Uint8Array(32).fill(8));
const sigA = bs58.encode(new Uint8Array(64).fill(6));
const sigB = bs58.encode(new Uint8Array(64).fill(7));
const binding: EconomyBinding = {
  economy_id: 'economy_fixture',
  agent_id: 'agent_fixture',
  owner_id: 'owner_fixture',
  launch_intent_id: 'launch_fixture',
  network: 'devnet',
  genesis_hash: 'FIXTURE_GENESIS',
  mint_address: mint.toBase58(),
  creator_public_key: creator.toBase58(),
  launch_signature: 'fixture_launch',
  launch_slot: 42,
};

function makeFixture() {
  const getGenesisHash = vi.fn(async () => binding.genesis_hash);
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
    service: createEconomyReadOnlyService(connection, { devnet: binding.genesis_hash }),
    getGenesisHash,
    getSignatureStatuses,
    getTransaction,
    getMultipleAccountsInfoAndContext,
  };
}

describe('createEconomyReadOnlyService HTTP query, duplicate JSON key, and cache-control guards', () => {
  it('rejects non-empty query strings on POST read routes without invoking RPC', async () => {
    const f = makeFixture();
    const cases: [string, unknown][] = [
      ['/economy/genesis?extra=1', {}],
      ['/economy/signature-status?commitment=processed', { signature: sigA }],
      ['/economy/transaction?slot=1', { signature: sigA }],
      ['/economy/state?network=mainnet-beta', { binding }],
    ];
    for (const [pathAndQuery, payload] of cases) {
      const res = await f.service.fetch(
        new Request(`https://fixture.internal${pathAndQuery}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      );
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
    }
    expect(f.getGenesisHash).not.toHaveBeenCalled();
    expect(f.getSignatureStatuses).not.toHaveBeenCalled();
    expect(f.getTransaction).not.toHaveBeenCalled();
    expect(f.getMultipleAccountsInfoAndContext).not.toHaveBeenCalled();
  });

  it('rejects duplicate JSON object keys at top level and nested inside binding', async () => {
    const f = makeFixture();
    const dupSig = `{"signature":"${sigA}","signature":"${sigB}"}`;
    const res1 = await f.service.fetch(
      new Request('https://fixture.internal/economy/signature-status', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: dupSig,
      }),
    );
    expect(res1.status).toBe(422);
    expect(await res1.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });

    const bindingJson = JSON.stringify(binding);
    const dupNested = `{"binding":{${bindingJson.slice(1, -1)},"network":"mainnet-beta"}}`;
    const res2 = await f.service.fetch(
      new Request('https://fixture.internal/economy/state', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: dupNested,
      }),
    );
    expect(res2.status).toBe(422);
    expect(await res2.json()).toEqual({ error: { code: 'INVALID_ECONOMY_READ_REQUEST' } });
    expect(f.getSignatureStatuses).not.toHaveBeenCalled();
    expect(f.getMultipleAccountsInfoAndContext).not.toHaveBeenCalled();
  });

  it('sets Cache-Control: no-store on all success and error responses', async () => {
    const f = makeFixture();
    const ok = await f.service.fetch(
      new Request('https://fixture.internal/economy/genesis', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');

    const notFound = await f.service.fetch(
      new Request('https://fixture.internal/economy/unknown', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get('cache-control')).toBe('no-store');

    const bad = await f.service.fetch(
      new Request('https://fixture.internal/economy/genesis', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }),
    );
    expect(bad.status).toBe(422);
    expect(bad.headers.get('cache-control')).toBe('no-store');

    f.getGenesisHash.mockRejectedValueOnce(new Error('rpc down'));
    const unavailable = await f.service.fetch(
      new Request('https://fixture.internal/economy/genesis', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('cache-control')).toBe('no-store');
  });
});
