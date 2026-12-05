import { describe, expect, it } from 'vitest';
import { Keypair, type Connection } from '@solana/web3.js';
import { createEconomyRpcAdapter } from '../src/economy/rpc.js';
import { LaunchError } from '../src/metadata.js';

function makeTx(mutate?: (tx: Record<string, any>) => void) {
  const payer = Keypair.generate().publicKey;
  const program = Keypair.generate().publicKey;
  const tx: Record<string, any> = {
    slot: 42,
    transaction: {
      signatures: ['sig1'],
      message: {
        getAccountKeys: () => ({
          length: 2,
          get: (index: number) => (index === 0 ? payer : index === 1 ? program : undefined),
        }),
        compiledInstructions: [
          { programIdIndex: 1, accountKeyIndexes: [0], data: new Uint8Array([1, 2, 3]) },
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
      innerInstructions: [],
    },
  };
  if (mutate) mutate(tx);
  return tx;
}

describe('createEconomyRpcAdapter meta, transaction, account keys, and privilege flag guards', () => {
  it('treats array-shaped meta as unavailable (null) instead of accepting attached properties', async () => {
    const arrayMeta: any = [];
    arrayMeta.err = null;
    arrayMeta.fee = 5000;
    arrayMeta.preBalances = [100_000, 1];
    arrayMeta.postBalances = [95_000, 1];
    arrayMeta.innerInstructions = [];
    const adapter = createEconomyRpcAdapter({
      getTransaction: async () =>
        makeTx((tx) => {
          tx.meta = arrayMeta;
        }),
    } as unknown as Connection);
    await expect(adapter.getFeeTransaction('sig1')).resolves.toBeNull();
  });

  it('rejects array-shaped transaction objects with LaunchError INVALID_TRANSACTION_SIGNATURES', async () => {
    const arrayTx: any = [];
    const base = makeTx();
    arrayTx.signatures = base.transaction.signatures;
    arrayTx.message = base.transaction.message;
    const adapter = createEconomyRpcAdapter({
      getTransaction: async () => ({ ...base, transaction: arrayTx }),
    } as unknown as Connection);
    await expect(adapter.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
    await expect(adapter.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'INVALID_TRANSACTION_SIGNATURES',
    });
  });

  it('fails closed with LaunchError MALFORMED_TRANSACTION_MESSAGE when getAccountKeys returns null, non-object, or invalid length/get', async () => {
    for (const badKeys of [
      null,
      undefined,
      { length: -1, get: () => undefined },
      { length: 2.5, get: () => undefined },
      { length: 2, get: 'not-a-function' },
    ]) {
      const adapter = createEconomyRpcAdapter({
        getTransaction: async () =>
          makeTx((tx) => {
            tx.transaction.message.getAccountKeys = () => badKeys;
          }),
      } as unknown as Connection);
      await expect(adapter.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
      await expect(adapter.getFeeTransaction('sig1')).rejects.toMatchObject({
        code: 'MALFORMED_TRANSACTION_MESSAGE',
      });
    }
  });

  it('rejects non-boolean isAccountSigner or isAccountWritable results with LaunchError MALFORMED_TRANSACTION_MESSAGE', async () => {
    const badSigner = createEconomyRpcAdapter({
      getTransaction: async () =>
        makeTx((tx) => {
          tx.transaction.message.isAccountSigner = () => 1;
        }),
    } as unknown as Connection);
    await expect(badSigner.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
    await expect(badSigner.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_TRANSACTION_MESSAGE',
    });

    const badWritable = createEconomyRpcAdapter({
      getTransaction: async () =>
        makeTx((tx) => {
          tx.transaction.message.isAccountWritable = () => undefined;
        }),
    } as unknown as Connection);
    await expect(badWritable.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
    await expect(badWritable.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_TRANSACTION_MESSAGE',
    });
  });

  it('rejects account keys missing callable toBase58 or returning non-string/empty with LaunchError', async () => {
    for (const badKey of [{}, { toBase58: 123 }, { toBase58: () => 42 }, { toBase58: () => '' }]) {
      const adapter = createEconomyRpcAdapter({
        getTransaction: async () =>
          makeTx((tx) => {
            tx.transaction.message.getAccountKeys = () => ({ length: 2, get: () => badKey });
          }),
      } as unknown as Connection);
      await expect(adapter.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
      await expect(adapter.getFeeTransaction('sig1')).rejects.toMatchObject({
        code: 'MALFORMED_TRANSACTION_MESSAGE',
      });
    }
  });
});
