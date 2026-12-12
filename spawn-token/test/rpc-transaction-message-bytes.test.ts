import vm from 'node:vm';
import type { Connection } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { LaunchError } from '../src/metadata.js';
import { createSolanaRpcAdapters } from '../src/rpc.js';

function makeConnection(serialized: unknown): Connection {
  return {
    getTransaction: async () => ({
      slot: 42,
      meta: { err: null },
      transaction: {
        signatures: ['sig1'],
        message: { serialize: () => serialized },
      },
    }),
  } as unknown as Connection;
}

describe('createSolanaRpcAdapters getTransaction serialized message guard', () => {
  it('accepts cross-realm Uint8Array returned by message.serialize()', async () => {
    const crossRealm = vm.runInNewContext('new Uint8Array([1, 2, 3, 4])') as Uint8Array;
    expect(crossRealm instanceof Uint8Array).toBe(false);
    const { receipt } = createSolanaRpcAdapters(makeConnection(crossRealm));
    const tx = await receipt.getTransaction('sig1');
    expect(tx?.message_base64).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
  });

  it('throws LaunchError(MALFORMED_TRANSACTION_MESSAGE) for detached Uint8Array instead of raw TypeError', async () => {
    const detached = new Uint8Array([1, 2, 3, 4]);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    const { receipt } = createSolanaRpcAdapters(makeConnection(detached));
    await expect(receipt.getTransaction('sig1')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof LaunchError && err.code === 'MALFORMED_TRANSACTION_MESSAGE',
    );
  });

  it('rejects revoked Proxy and out-of-bounds resized ArrayBuffer views, and ignores forged subclass iterators', async () => {
    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array([1, 2, 3, 4]), {});
    revoke();
    const ResizableArrayBuffer = ArrayBuffer as unknown as new (
      byteLength: number,
      options?: { maxByteLength?: number },
    ) => ArrayBuffer & { resize(n: number): void };
    const rab = new ResizableArrayBuffer(8, { maxByteLength: 16 });
    const oob = new Uint8Array(rab, 0, 8);
    rab.resize(2);

    for (const bad of [revoked, oob]) {
      const { receipt } = createSolanaRpcAdapters(makeConnection(bad));
      await expect(receipt.getTransaction('sig1')).rejects.toSatisfy(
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
    const forged = new ForgedIteratorUint8Array([1, 2, 3, 4]);
    const { receipt } = createSolanaRpcAdapters(makeConnection(forged));
    const tx = await receipt.getTransaction('sig1');
    expect(tx?.message_base64).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
  });
});
