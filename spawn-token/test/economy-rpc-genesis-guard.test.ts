import { describe, expect, it } from 'vitest';
import type { Connection } from '@solana/web3.js';
import { createEconomyRpcAdapter } from '../src/economy/rpc.js';
import { LaunchError } from '../src/metadata.js';

const adapterReturning = (value: unknown) =>
  createEconomyRpcAdapter({
    getGenesisHash: async () => value,
  } as unknown as Connection);

describe('createEconomyRpcAdapter genesis hash guard', () => {
  it.each([12345, '', '   ', 'abc\ndef', ' genesis-hash', 'genesis-hash ', '\ud800', 'a'.repeat(5000), null, undefined, {}, []])(
    'refuses a malformed genesis answer %j as a typed error',
    async (value) => {
      await expect(adapterReturning(value).getGenesisHash()).rejects.toThrowError(
        LaunchError,
      );
      await expect(adapterReturning(value).getGenesisHash()).rejects.toMatchObject({
        code: 'INVALID_GENESIS_HASH',
      });
    },
  );

  it('passes a well-formed genesis hash through unchanged', async () => {
    await expect(
      adapterReturning('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d').getGenesisHash(),
    ).resolves.toBe('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
    // No base58 format check: fake fixture genesis values stay valid,
    // matching the launch/receipt adapters.
    await expect(adapterReturning('genesis-hash').getGenesisHash()).resolves.toBe(
      'genesis-hash',
    );
  });
});
