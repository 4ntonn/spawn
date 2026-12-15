import { describe, expect, it } from 'vitest';
import type { Connection } from '@solana/web3.js';
import { createSolanaRpcAdapters } from '../src/rpc.js';

const adaptersWith = (connection: Record<string, unknown>) =>
  createSolanaRpcAdapters(connection as unknown as Connection);

describe('createSolanaRpcAdapters genesis hash and block height guards', () => {
  it('rejects a non-string or empty genesis hash on both adapters with INVALID_GENESIS_HASH', async () => {
    for (const bad of [12345, '', '   ', 'abc\ndef', ' FAKE_GENESIS_DEVNET', '\ud800', 'a'.repeat(5000), null, undefined, {}, []]) {
      const adapters = adaptersWith({ getGenesisHash: async () => bad });
      await expect(adapters.launch.getGenesisHash()).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_GENESIS_HASH',
      });
      await expect(adapters.receipt.getGenesisHash()).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_GENESIS_HASH',
      });
    }
  });

  it('rejects a negative, fractional, or non-numeric block height with INVALID_BLOCK_HEIGHT', async () => {
    for (const bad of [-1, 1.5, Number.NaN, '80', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
      const adapters = adaptersWith({ getBlockHeight: async () => bad });
      await expect(adapters.launch.getBlockHeight()).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_BLOCK_HEIGHT',
      });
    }
  });

  it('passes through a well-formed genesis hash and block height unchanged', async () => {
    const adapters = adaptersWith({
      getGenesisHash: async () => 'FAKE_GENESIS_DEVNET',
      getBlockHeight: async () => 80,
    });
    await expect(adapters.launch.getGenesisHash()).resolves.toBe('FAKE_GENESIS_DEVNET');
    await expect(adapters.receipt.getGenesisHash()).resolves.toBe('FAKE_GENESIS_DEVNET');
    await expect(adapters.launch.getBlockHeight()).resolves.toBe(80);
  });
});
