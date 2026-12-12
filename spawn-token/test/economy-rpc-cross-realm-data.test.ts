import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { Keypair, type Connection } from '@solana/web3.js';
import { createEconomyRpcAdapter } from '../src/economy/rpc.js';
import { LaunchError } from '../src/metadata.js';

function baseTransaction(data: unknown) {
  const payer = Keypair.generate().publicKey;
  const program = Keypair.generate().publicKey;
  return {
    slot: 42,
    transaction: {
      signatures: ['sig1'],
      message: {
        getAccountKeys: () => ({
          length: 2,
          get: (index: number) => (index === 0 ? payer : index === 1 ? program : undefined),
        }),
        compiledInstructions: [
          { programIdIndex: 1, accountKeyIndexes: [0], data },
        ],
        isAccountSigner: (index: number) => index === 0,
        isAccountWritable: (index: number) => index === 0,
      },
    },
    meta: {
      err: null,
      fee: 5000,
      loadedAddresses: undefined,
      preBalances: [100_000, 1],
      postBalances: [95_000, 1],
      innerInstructions: undefined,
    },
  };
}

describe('createEconomyRpcAdapter getFeeTransaction instruction data guard', () => {
  it('accepts cross-realm Uint8Array instruction data', async () => {
    const crossRealm = vm.runInNewContext('new Uint8Array([1, 2, 3])') as Uint8Array;
    expect(crossRealm instanceof Uint8Array).toBe(false);
    const adapter = createEconomyRpcAdapter({
      getTransaction: async () => baseTransaction(crossRealm),
    } as unknown as Connection);
    const tx = await adapter.getFeeTransaction('sig1');
    expect(tx?.instructions[0]?.data_base64).toBe(Buffer.from([1, 2, 3]).toString('base64'));
  });

  it('throws LaunchError(MALFORMED_TRANSACTION_MESSAGE) for detached Uint8Array instruction data instead of an empty base64', async () => {
    const detached = new Uint8Array([1, 2, 3]);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    const adapter = createEconomyRpcAdapter({
      getTransaction: async () => baseTransaction(detached),
    } as unknown as Connection);
    await expect(adapter.getFeeTransaction('sig1')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LaunchError && err.code === 'MALFORMED_TRANSACTION_MESSAGE',
    );
  });

  it('rejects revoked Proxy and out-of-bounds resized ArrayBuffer views, and ignores forged subclass iterators', async () => {
    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3]), {});
    revoke();
    const ResizableArrayBuffer = ArrayBuffer as unknown as new (
      byteLength: number,
      options?: { maxByteLength?: number },
    ) => ArrayBuffer & { resize(n: number): void };
    const rab = new ResizableArrayBuffer(8, { maxByteLength: 16 });
    const oob = new Uint8Array(rab, 0, 8);
    rab.resize(2);

    for (const bad of [revoked, oob]) {
      const adapter = createEconomyRpcAdapter({
        getTransaction: async () => baseTransaction(bad),
      } as unknown as Connection);
      await expect(adapter.getFeeTransaction('sig1')).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof LaunchError && err.code === 'MALFORMED_TRANSACTION_MESSAGE',
      );
    }

    class ForgedIteratorUint8Array extends Uint8Array {
      override *[Symbol.iterator](): ArrayIterator<number> {
        yield 0xde;
        yield 0xad;
      }
    }
    const forged = new ForgedIteratorUint8Array([1, 2, 3]);
    const adapter = createEconomyRpcAdapter({
      getTransaction: async () => baseTransaction(forged),
    } as unknown as Connection);
    const tx = await adapter.getFeeTransaction('sig1');
    expect(tx?.instructions[0]?.data_base64).toBe(Buffer.from([1, 2, 3]).toString('base64'));
  });
});
