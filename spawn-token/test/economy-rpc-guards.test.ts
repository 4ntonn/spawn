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

describe('createEconomyRpcAdapter sparse array and message shape guards', () => {
  it('rejects sparse signature arrays with LaunchError INVALID_TRANSACTION_SIGNATURES', async () => {
    const sparseSigs = ['sig1'];
    sparseSigs.length = 2;
    const adapter = createEconomyRpcAdapter({
      getTransaction: async () => makeTx((tx) => {
        tx.transaction.signatures = sparseSigs;
      }),
    } as unknown as Connection);
    await expect(adapter.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
    await expect(adapter.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'INVALID_TRANSACTION_SIGNATURES',
    });
  });

  it('rejects sparse innerInstructions, group.instructions, and ix.accounts arrays with LaunchError MALFORMED_INNER_INSTRUCTION', async () => {
    const sparseGroups = [{ index: 0, instructions: [{ programIdIndex: 1, accounts: [0], data: '11' }] }];
    sparseGroups.length = 2;
    const sparseGroupAdapter = createEconomyRpcAdapter({
      getTransaction: async () => makeTx((tx) => {
        tx.meta.innerInstructions = sparseGroups;
      }),
    } as unknown as Connection);
    await expect(sparseGroupAdapter.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
    await expect(sparseGroupAdapter.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_INNER_INSTRUCTION',
    });

    const sparseInnerIx = [{ programIdIndex: 1, accounts: [0], data: '11' }];
    sparseInnerIx.length = 2;
    const sparseInnerAdapter = createEconomyRpcAdapter({
      getTransaction: async () => makeTx((tx) => {
        tx.meta.innerInstructions = [{ index: 0, instructions: sparseInnerIx }];
      }),
    } as unknown as Connection);
    await expect(sparseInnerAdapter.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_INNER_INSTRUCTION',
    });

    const sparseAccounts = [0];
    sparseAccounts.length = 2;
    const sparseAccountsAdapter = createEconomyRpcAdapter({
      getTransaction: async () => makeTx((tx) => {
        tx.meta.innerInstructions = [{ index: 0, instructions: [{ programIdIndex: 1, accounts: sparseAccounts, data: '11' }] }];
      }),
    } as unknown as Connection);
    await expect(sparseAccountsAdapter.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_INNER_INSTRUCTION',
    });
  });

  it('fails closed with LaunchError MALFORMED_TRANSACTION_MESSAGE on missing message or sparse compiled instructions', async () => {
    const missingMessage = createEconomyRpcAdapter({
      getTransaction: async () => makeTx((tx) => {
        tx.transaction.message = null;
      }),
    } as unknown as Connection);
    await expect(missingMessage.getFeeTransaction('sig1')).rejects.toThrowError(LaunchError);
    await expect(missingMessage.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_TRANSACTION_MESSAGE',
    });

    const sparseCompiled = [{ programIdIndex: 1, accountKeyIndexes: [0], data: new Uint8Array([1]) }];
    sparseCompiled.length = 2;
    const sparseCompiledAdapter = createEconomyRpcAdapter({
      getTransaction: async () => makeTx((tx) => {
        tx.transaction.message.compiledInstructions = sparseCompiled;
      }),
    } as unknown as Connection);
    await expect(sparseCompiledAdapter.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_TRANSACTION_MESSAGE',
    });

    const sparseAccountIndexes = [0];
    sparseAccountIndexes.length = 2;
    const sparseIndexesAdapter = createEconomyRpcAdapter({
      getTransaction: async () => makeTx((tx) => {
        tx.transaction.message.compiledInstructions = [
          { programIdIndex: 1, accountKeyIndexes: sparseAccountIndexes, data: new Uint8Array([1]) },
        ];
      }),
    } as unknown as Connection);
    await expect(sparseIndexesAdapter.getFeeTransaction('sig1')).rejects.toMatchObject({
      code: 'MALFORMED_TRANSACTION_MESSAGE',
    });
  });
});
