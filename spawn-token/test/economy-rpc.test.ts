import { describe, expect, it } from 'vitest';
import { Keypair, type Connection } from '@solana/web3.js';
import { createEconomyRpcAdapter } from '../src/economy/rpc.js';
import { LaunchError } from '../src/metadata.js';

function baseTransaction(overrides: {
  slot?: number;
  preBalances?: unknown;
  postBalances?: unknown;
  innerInstructions?: unknown;
} = {}) {
  const payer = Keypair.generate().publicKey;
  const program = Keypair.generate().publicKey;
  return {
    slot: overrides.slot ?? 42,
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
      preBalances: 'preBalances' in overrides ? overrides.preBalances : [100_000, 1],
      postBalances: 'postBalances' in overrides ? overrides.postBalances : [95_000, 1],
      innerInstructions: overrides.innerInstructions,
    },
  };
}

describe('createEconomyRpcAdapter malformed RPC payload guards', () => {
  it('rejects non-safe-integer or negative slots and non-array value in getSignatureStatus with LaunchError', async () => {
    for (const slot of [Number.NaN, Number.POSITIVE_INFINITY, -1, 12.5]) {
      const adapter = createEconomyRpcAdapter({
        getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'finalized', err: null, slot }] }),
      } as unknown as Connection);
      await expect(adapter.getSignatureStatus('sig')).rejects.toThrowError(LaunchError);
      await expect(adapter.getSignatureStatus('sig')).rejects.toMatchObject({ code: 'INVALID_STATUS_SLOT' });
    }
    const badResult = createEconomyRpcAdapter({
      getSignatureStatuses: async () => ({ value: null }),
    } as unknown as Connection);
    await expect(badResult.getSignatureStatus('sig')).rejects.toMatchObject({ code: 'INVALID_SIGNATURE_STATUS' });
  });

  it('rejects invalid slots, non-array balance arrays, invalid inner instruction indices, and malformed base58 data with LaunchError', async () => {
    for (const slot of [Number.NaN, Number.POSITIVE_INFINITY, -1, 4.25]) {
      const adapter = createEconomyRpcAdapter({
        getTransaction: async () => baseTransaction({ slot }),
      } as unknown as Connection);
      await expect(adapter.getFeeTransaction('sig')).rejects.toMatchObject({ code: 'INVALID_TRANSACTION_SLOT' });
    }

    const missingBalances = createEconomyRpcAdapter({
      getTransaction: async () => baseTransaction({ preBalances: undefined }),
    } as unknown as Connection);
    await expect(missingBalances.getFeeTransaction('sig')).rejects.toMatchObject({ code: 'INCOMPLETE_TRANSACTION_BALANCES' });

    const badGroupIndex = createEconomyRpcAdapter({
      getTransaction: async () =>
        baseTransaction({
          innerInstructions: [{ index: -1, instructions: [{ programIdIndex: 1, accounts: [0], data: '11' }] }],
        }),
    } as unknown as Connection);
    await expect(badGroupIndex.getFeeTransaction('sig')).rejects.toMatchObject({ code: 'MALFORMED_INNER_INSTRUCTION' });

    for (const badData of ['0OIl', null, 123]) {
      const badInnerData = createEconomyRpcAdapter({
        getTransaction: async () =>
          baseTransaction({
            innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 1, accounts: [0], data: badData }] }],
          }),
      } as unknown as Connection);
      await expect(badInnerData.getFeeTransaction('sig')).rejects.toThrowError(LaunchError);
      await expect(badInnerData.getFeeTransaction('sig')).rejects.toMatchObject({ code: 'MALFORMED_INNER_INSTRUCTION_DATA' });
    }
  });

  it('rejects out-of-range or duplicate inner-instruction group indices and non-integer account indices', async () => {
    const outOfRangeGroup = createEconomyRpcAdapter({
      getTransaction: async () =>
        baseTransaction({
          innerInstructions: [{ index: 1, instructions: [{ programIdIndex: 1, accounts: [0], data: '11' }] }],
        }),
    } as unknown as Connection);
    await expect(outOfRangeGroup.getFeeTransaction('sig')).rejects.toMatchObject({ code: 'MALFORMED_INNER_INSTRUCTION' });

    const duplicateGroup = createEconomyRpcAdapter({
      getTransaction: async () =>
        baseTransaction({
          innerInstructions: [
            { index: 0, instructions: [{ programIdIndex: 1, accounts: [0], data: '11' }] },
            { index: 0, instructions: [{ programIdIndex: 1, accounts: [0], data: '11' }] },
          ],
        }),
    } as unknown as Connection);
    await expect(duplicateGroup.getFeeTransaction('sig')).rejects.toMatchObject({ code: 'MALFORMED_INNER_INSTRUCTION' });

    const stringAccountIndex = createEconomyRpcAdapter({
      getTransaction: async () => {
        const tx = baseTransaction({
          innerInstructions: [{ index: 0, instructions: [{ programIdIndex: '1', accounts: ['0'], data: '11' }] }],
        });
        const keys = [Keypair.generate().publicKey, Keypair.generate().publicKey];
        tx.transaction.message.getAccountKeys = () => ({
          length: 2,
          get: (index: number) => keys[index as unknown as number],
        });
        return tx;
      },
    } as unknown as Connection);
    await expect(stringAccountIndex.getFeeTransaction('sig')).rejects.toMatchObject({ code: 'MISSING_TRANSACTION_ACCOUNT' });
  });

  it('rejects array signature-status entries and unknown confirmationStatus values like the launch adapter', async () => {
    const arrayEntry: any = [];
    arrayEntry.err = null;
    arrayEntry.slot = 42;
    arrayEntry.confirmationStatus = 'finalized';
    const arrayStatus = createEconomyRpcAdapter({
      getSignatureStatuses: async () => ({ value: [arrayEntry] }),
    } as unknown as Connection);
    await expect(arrayStatus.getSignatureStatus('sig')).rejects.toMatchObject({ code: 'INVALID_SIGNATURE_STATUS' });
    for (const confirmationStatus of ['bogus', 'Finalized', 123, {}]) {
      const adapter = createEconomyRpcAdapter({
        getSignatureStatuses: async () => ({ value: [{ confirmationStatus, err: null, slot: 42 }] }),
      } as unknown as Connection);
      await expect(adapter.getSignatureStatus('sig')).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_SIGNATURE_STATUS' });
    }
    for (const confirmationStatus of ['processed', 'confirmed', 'finalized', null, undefined]) {
      const adapter = createEconomyRpcAdapter({
        getSignatureStatuses: async () => ({ value: [{ confirmationStatus, err: null, slot: 42 }] }),
      } as unknown as Connection);
      await expect(adapter.getSignatureStatus('sig')).resolves.toEqual({ confirmation_status: confirmationStatus ?? null, err: null, slot: 42 });
    }
  });

  it('guards missing err fields and malformed transaction signatures', async () => {
    const missingStatusErr = createEconomyRpcAdapter({
      getSignatureStatuses: async () => ({ value: [{ confirmationStatus: 'finalized', slot: 42 }] }),
    } as unknown as Connection);
    await expect(missingStatusErr.getSignatureStatus('sig')).rejects.toMatchObject({ code: 'INVALID_SIGNATURE_STATUS' });

    const missingMetaErr = createEconomyRpcAdapter({
      getTransaction: async () => {
        const tx = baseTransaction();
        delete (tx.meta as Record<string, unknown>).err;
        return tx;
      },
    } as unknown as Connection);
    await expect(missingMetaErr.getFeeTransaction('sig')).resolves.toBeNull();

    const emptySignatures = createEconomyRpcAdapter({
      getTransaction: async () => {
        const tx = baseTransaction();
        tx.transaction.signatures = [];
        return tx;
      },
    } as unknown as Connection);
    await expect(emptySignatures.getFeeTransaction('sig')).rejects.toMatchObject({ code: 'INVALID_TRANSACTION_SIGNATURES' });
  });
});
